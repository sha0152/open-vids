import type { CanvasResolution } from "@hyperframes/parsers";
import type { RegistryItem } from "@hyperframes/core";
import type { BundleOptions } from "@hyperframes/core/compiler";
import type { ProjectHistory } from "./history/projectHistory.js";
import type { AgentGateway } from "./agent/gateway.js";
import type { WebsiteStyle } from "@hyperframes/agent-protocol";

/** Resolved info about a single project. */
export interface ResolvedProject {
  id: string;
  dir: string;
  title?: string;
  sessionId?: string;
}

/** Observable render job state, polled by the SSE progress handler. */
export interface RenderJobState {
  id: string;
  /**
   * `queued`: waiting for the machine-wide render slot (see render/renderQueue.ts); the route, not the adapter, owns
   * this state. An adapter's own job only ever goes `rendering` → `complete` | `failed` | `cancelled`.
   */
  status: "queued" | "rendering" | "complete" | "failed" | "cancelled";
  progress: number;
  stage?: string;
  /** While `queued`: 1 for the next render to start, 2 for the one after, and so on. */
  queuePosition?: number;
  /** While `queued`: the project of the render that holds the slot now. */
  queueHolder?: { projectName: string };
  outputPath: string;
  error?: string;
  /**
   * Optional abort hook set by the adapter. The cancel route calls this to
   * stop an in-flight render; adapters that can't abort may omit it (the
   * route still marks the job cancelled so the SSE stream terminates).
   */
  cancel?: () => void;
  /**
   * Optional: settles when the render has fully stopped (output written or removed, children gone). The queue frees
   * the render slot then; without it the slot is freed once `status` leaves `rendering`.
   */
  finished?: Promise<unknown>;
}

export interface FastCaptureReason {
  code: string;
  message: string;
  fixHint: string;
  /** True when the fix is a composition/settings edit, not an environment limit. */
  fixable: boolean;
  file?: string;
  line?: number;
  snippet?: string;
}

/** Source-level answer to "will this render take the fast drawElement path?" */
export interface FastCaptureStatus {
  available: boolean;
  /** True when at least one blocker can be fixed by editing the composition. */
  canFix: boolean;
  /** Long-render worker count this machine uses on the drawElement path. */
  workerCount: number;
  reasons: FastCaptureReason[];
}

export interface MediaProcessingJobState {
  id: string;
  status: "processing" | "complete" | "failed";
  progress: number;
  stage?: string;
  inputAssetPath: string;
  outputAssetPath: string;
  outputPath: string;
  backgroundOutputAssetPath?: string;
  backgroundOutputPath?: string;
  error?: string;
  provider?: string;
  framesProcessed?: number;
  durationSeconds?: number;
  avgMsPerFrame?: number;
}

/** Lint result from the core linter. */
export interface LintResult {
  findings: Array<{
    code?: string;
    severity: string;
    message: string;
    file?: string;
    fixHint?: string;
  }>;
}

export interface ProjectLintResult {
  results: Array<{ file: string; result: LintResult }>;
}

export interface StudioSelectionTextField {
  key: string;
  label: string;
  value: string;
  tagName: string;
  source: "self" | "child" | "text-node";
}

export interface StudioSelectionSnapshot {
  schemaVersion: 1;
  projectId: string;
  compositionPath: string;
  sourceFile: string;
  currentTime: number;
  target: {
    id?: string | null;
    hfId?: string;
    selector?: string;
    selectorIndex?: number;
  };
  label: string;
  tagName: string;
  boundingBox: { x: number; y: number; width: number; height: number };
  textContent: string | null;
  dataAttributes: Record<string, string>;
  inlineStyles: Record<string, string>;
  computedStyles: Record<string, string>;
  textFields: StudioSelectionTextField[];
  capabilities: Record<string, boolean | string | undefined>;
  thumbnailUrl: string;
}

export interface StudioSelectionResponse {
  selection: StudioSelectionSnapshot | null;
  updatedAt: string | null;
}

/**
 * Adapter interface — injected by each consumer to handle host-specific behavior.
 * The shared API module calls these methods; each host (vite dev, CLI embedded)
 * provides its own implementation.
 */
export interface StudioApiAdapter {
  /** List all available projects. */
  listProjects(): Promise<ResolvedProject[]> | ResolvedProject[];

  /** Resolve a project ID (or session ID) to its directory. Returns null if not found. */
  resolveProject(id: string): Promise<ResolvedProject | null> | ResolvedProject | null;

  /** Optional: project-scoped local agent runtime gateway. */
  agent?: AgentGateway;

  /**
   * Optional: the project's current history. A history refuses every call once its folder is replaced (a
   * deleted `.hyperframes`, a new project there), so keep them in `historyCache`, which reopens. Else routes 404.
   */
  history?: (project: ResolvedProject) => Promise<ProjectHistory | null> | ProjectHistory | null;

  /** Bundle a project directory into a single HTML string, forwarding `options` over the host's own. */
  bundle(
    projectDir: string,
    options?: Pick<BundleOptions, "stampHfIds" | "onRead">,
  ): Promise<string | null>;

  /** Optional: cached signature for project files that should invalidate preview frame caches. */
  getProjectSignature?: (projectDir: string) => string;

  /** Optional: drop the cached signature after the server itself rewrote project files (history restore). */
  invalidateProjectSignature?: (projectDir: string) => void;

  /** Lint a single HTML string. */
  lint(
    html: string,
    opts?: { filePath?: string; isSubComposition?: boolean },
  ): Promise<LintResult> | LintResult;

  /**
   * Lint the complete project, including relationships between files. Official
   * adapters provide this; the single-file method remains as a compatibility
   * fallback for third-party adapters compiled against older releases.
   */
  lintProject?: (projectDir: string) => Promise<ProjectLintResult> | ProjectLintResult;

  /**
   * Report whether the composition can take the fast drawElement capture path,
   * and the source-level blockers when it cannot. Optional so adapters built
   * against older releases keep working; the route answers `not_supported`.
   */
  checkFastCapture?: (opts: {
    project: ResolvedProject;
    composition?: string;
    resolution?: string;
  }) => Promise<FastCaptureStatus> | FastCaptureStatus;

  /** URL to the hyperframe runtime JS (injected into preview HTML). */
  runtimeUrl: string;

  /**
   * Optional: post-process preview HTML before Studio augments it.
   * Useful when preview must mirror render-time compilation steps.
   */
  transformPreviewHtml?: (opts: {
    html: string;
    project: ResolvedProject;
    activeCompositionPath: string;
  }) => Promise<string> | string;

  /** Directory where render output files are stored. */
  rendersDir(project: ResolvedProject): string;

  /**
   * Start a render job. The adapter owns the async execution and must
   * update the returned RenderJobState object reactively.
   */
  startRender(opts: {
    project: ResolvedProject;
    outputPath: string;
    format: "mp4" | "webm" | "mov";
    /**
     * Frame rate as an exact rational. The HTTP layer (POST
     * `/projects/:id/render`) accepts either a JSON number (integer fps,
     * `30`) or a JSON string (ffmpeg-style rational, `"30000/1001"`); the
     * route normalizes both into `Fps` before invoking the adapter, so
     * adapter implementations only ever see the rational form.
     */
    fps: import("@hyperframes/core").Fps;
    quality: string;
    jobId: string;
    /**
     * Optional output resolution preset. See `resolveDeviceScaleFactor` in
     * the producer for the integer-scale + aspect + HDR constraints.
     */
    outputResolution?: CanvasResolution;
    /** Entry file relative to projectDir (e.g. "compositions/intro.html"). Defaults to index.html. */
    composition?: string;
    /**
     * Composition-variable overrides ({variableId: value}), forwarded to the
     * producer's RenderConfig.variables and injected as window.__hfVariables —
     * the same channel `hyperframes render --variables` uses.
     */
    variables?: Record<string, unknown>;
  }): RenderJobState;

  startBackgroundRemoval?: (opts: {
    project: ResolvedProject;
    inputPath: string;
    inputAssetPath: string;
    outputPath: string;
    outputAssetPath: string;
    backgroundOutputPath?: string;
    backgroundOutputAssetPath?: string;
    quality: "fast" | "balanced" | "best";
    device?: "auto" | "cpu" | "coreml" | "cuda";
    jobId: string;
  }) => MediaProcessingJobState;

  /** Optional: generate a thumbnail at the route's explicit output dimensions. */
  generateThumbnail?: (opts: {
    project: ResolvedProject;
    compPath: string;
    seekTime: number;
    width: number;
    height: number;
    outputWidth: number;
    outputHeight: number;
    previewUrl: string;
    selector?: string;
    format?: "jpeg" | "png";
    selectorIndex?: number;
    signal: AbortSignal;
  }) => Promise<Buffer | null>;

  /** Optional: resolve session ID to project (multi-project mode). */
  resolveSession?: (sessionId: string) => Promise<{ projectId: string; title: string } | null>;

  /** Optional: list all registry items (blocks + components) for the catalog. */
  listRegistryCatalog?(): Promise<RegistryItem[]>;

  /**
   * Optional: install a registry item into a project directory. `primary` is the project-relative path of the
   * item's own file, whether it was just written or kept because the project had changed it.
   */
  installRegistryBlock?(opts: {
    project: ResolvedProject;
    blockName: string;
  }): Promise<{ written: string[]; block: RegistryItem; primary?: string }>;

  /**
   * Optional: the directory of the bundled caption skins, one folder per preset holding a `caption-skin.html`.
   * Null when the skins are not installed. The editing service's captions need it.
   */
  captionSkinsDir?(): string | null;

  /**
   * Optional: local speech recognition with word timestamps (the analysis service's transcript stage). Engine-neutral
   * output; rejects with an `Error` when recognition failed. Resolves `{ unavailable }` when this machine has no
   * recognizer and cannot install one. Aborting the signal stops the recognizer.
   */
  transcribeMedia?(opts: {
    /** Absolute path of the audio/video file. */
    inputPath: string;
    /** Language hint (`en`, `ru`); detected when absent. */
    language?: string;
    signal: AbortSignal;
    onProgress?: (message: string) => void;
  }): Promise<SpeechTranscription | { unavailable: string }>;

  /**
   * Optional: speaker diarization (who speaks when). Resolves `{ unavailable }` when no diarizer can run here; the
   * analysis then records a single-speaker map.
   */
  diarizeMedia?(opts: {
    inputPath: string;
    signal: AbortSignal;
    onProgress?: (message: string) => void;
  }): Promise<SpeakerDiarization | { unavailable: string }>;

  /**
   * Optional: the composition's layout at the given times, measured in headless Chrome (the QA service's layout
   * check): text that overlaps, captions colliding with other content, content outside the frame. Audits the
   * project's main composition as it is on disk. Resolves `{ unavailable }` when this machine cannot run it. Aborting
   * the signal stops the browser.
   */
  checkLayout?(opts: {
    project: ResolvedProject;
    /** Seconds of the composition to audit. */
    times: number[];
    signal: AbortSignal;
  }): Promise<LayoutCheckResult | { unavailable: string }>;

  /**
   * Optional: JPEG frames of a composition at the given seconds, the way the preview shows them (seek + screenshot
   * in headless Chrome, video frames included), without rendering a video. Captures the composition as it is on
   * disk. Resolves `{ unavailable }` when this machine cannot run it. Aborting the signal stops the browser.
   */
  captureFrames?(opts: {
    project: ResolvedProject;
    /** Project-relative composition file. */
    composition: string;
    /** Seconds on the composition timeline. */
    times: number[];
    /** Output width in pixels. */
    width: number;
    signal: AbortSignal;
  }): Promise<CompositionCapture | { unavailable: string }>;

  /**
   * Optional: renders a public web page in headless Chrome and extracts its visual identity (the website style
   * reader). The adapter runs the browser outside this process; every request the page makes is held to the public
   * address rules, and aborting the signal stops the browser. Resolves `{ error }` for a page that cannot be read.
   */
  inspectWebsite?(opts: { url: string; signal: AbortSignal }): Promise<WebsiteInspectionResult>;

  /**
   * Optional (full access to linked sites): records a public web page in real time as an H.264 MP4, in headless
   * Chrome outside this process under the same address rules as `inspectWebsite`. The file is written to
   * `outFile` (an absolute path the caller owns, outside the project); the caller moves it into the project.
   * Resolves `{ error }` for a page that cannot be recorded; aborting the signal stops the browser.
   */
  recordWebsite?(opts: {
    url: string;
    seconds: number;
    selector?: string;
    scroll?: boolean;
    width: number;
    height: number;
    outFile: string;
    signal: AbortSignal;
  }): Promise<WebsiteRecordingResult>;

  /**
   * Optional: the other projects this host knows (the `#` project mentions). `key` is the host's opaque per-project key
   * (the desktop shell's folder key); the browser and the agents only ever see keys and names. `resolve` answers where
   * a project is on disk, for this server only, or null when the key matches no project.
   */
  externalProjects?: {
    list(): Promise<ExternalProject[]>;
    resolve(key: string): Promise<ExternalProjectLocation | null>;
  };
}

export interface ExternalProject {
  key: string;
  name: string;
  /** When the user last opened it (epoch ms). */
  openedAt?: number;
  /**
   * Absolute folder, when the host knows it at list time: the list then needs no `resolve` per project. Server-side
   * only, like `ExternalProjectLocation.dir`: it never reaches a browser or an agent.
   */
  dir?: string;
}

export interface ExternalProjectLocation {
  key: string;
  name: string;
  /** Absolute folder; never leaves the server. */
  dir: string;
}

export type WebsiteRecordingResult =
  | {
      finalUrl: string;
      width: number;
      height: number;
      /** Seconds. */
      duration: number;
      notes: string[];
    }
  | WebsiteAdapterFailure;

export interface WebsiteAdapterFailure {
  error: {
    code: "blocked_by_policy" | "unavailable" | "network" | "unsupported";
    message: string;
  };
}

export interface WebsiteFile {
  /** A file name (no directories): `viewport.jpg`, `logo.svg`, `inter-var.woff2`. */
  name: string;
  mimeType: string;
  data: Uint8Array;
}

export interface WebsiteInspection {
  site: WebsiteStyle;
  /** `viewport.jpg` and `fullpage.jpg`. */
  screenshots: Array<WebsiteFile & { width: number; height: number }>;
  /** The best logo whose bytes were captured (SVG or a raster image), and where it came from. */
  logo: (WebsiteFile & { url: string }) | null;
  /** Self-hosted font files the page actually uses. */
  fonts: Array<
    WebsiteFile & { family: string; weight: number; style: "normal" | "italic"; url: string }
  >;
}

export type WebsiteInspectionResult =
  | WebsiteInspection
  | {
      error: {
        code: "blocked_by_policy" | "unavailable" | "network" | "unsupported";
        message: string;
      };
    };

/** One finding of the layout audit, engine-neutral (the CLI's `check` layout issue codes). */
export interface LayoutCheckFinding {
  /** Audit code: `content_overlap`, `text_occluded`, `canvas_overflow`, `frame_out_of_frame`, … */
  code: string;
  severity: "error" | "warning" | "info";
  /** Composition second of the sample that found it. */
  time: number;
  /** First and last sampled second it was seen at, when it held across samples. */
  firstSeen?: number;
  lastSeen?: number;
  selector: string;
  /** The other element (overlap, occlusion) or the box the element leaves. */
  containerSelector?: string;
  text?: string;
  message: string;
  fixHint?: string;
  /** Project file the element lives in. */
  sourceFile?: string;
  /** The element's `data-*` attributes (`data-hf-id` names its clip). */
  dataAttributes?: Record<string, string>;
}

export interface LayoutCheckResult {
  findings: LayoutCheckFinding[];
  /** The seconds that were audited. */
  samples: number[];
}

/** Words with timestamps as a recognizer produced them, before OpenVids builds sentences from them. */
export interface SpeechTranscription {
  words: Array<{ text: string; start: number; end: number }>;
  language: string | null;
  /** Informational (logs, manifest): which local engine ran, e.g. "whisper.cpp small". */
  producer: string;
}

export interface SpeakerDiarization {
  /** Speaker indexes are arbitrary but consistent within one result. */
  turns: Array<{ speaker: number; start: number; end: number }>;
  producer: string;
}

/** One captured frame of a composition. */
export interface CapturedFrame {
  /** The requested second. */
  time: number;
  /** The second that was captured (a request past the end is taken just before it). */
  capturedAt: number;
  /** JPEG bytes. */
  data: Uint8Array;
  width: number;
  height: number;
}

export interface CompositionCapture {
  /** The composition's length in seconds. */
  duration: number;
  /** In the order of the requested times. */
  frames: CapturedFrame[];
}
