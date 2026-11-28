# OpenVids

https://github.com/user-attachments/assets/f71dac75-51db-4b97-ae47-6906c84f5672

_Made in OpenVids._

**Website: [openvids.ai](https://openvids.ai)**

OpenVids is an open-source desktop video editor for macOS and Windows that you work in together with AI agents. You describe the video in chat; the agents cut footage, build the timeline, add captions and motion graphics, then render the result and check it. Editing, analysis and rendering run on your machine, and the project is a folder of plain files you can open and edit by hand. Agents call the model provider you connect (your prompts, transcripts and sampled video frames go there), Research searches and downloads from the sources the Asset Search policy allows, and OpenVids itself receives only anonymous usage statistics (which you can turn off) and the bug reports you choose to send; see [Usage statistics](#usage-statistics) and [Bug reports](#bug-reports).

It began as a snapshot of [HyperFrames](https://github.com/heygen-com/hyperframes) (HeyGen, Apache-2.0) and is developed here as its own app, with no npm distribution and no OpenVids account or cloud editing backend.

## What it does

- **Edit by chat.** A Director agent plans the work and hands it to specialists (Editor, Vision, Motion Designer, Research, Audio). Their edits land in the project files, so the timeline and preview update while they work.
- **Long recordings.** Transcription with word timestamps, speaker detection, pauses, shots and retakes are analysed locally and reused across turns to build a rough cut.
- **Story mode.** Lay the video out as a graph of sections, review it with AI, and build or rebuild the affected parts of the timeline.
- **Voiceover.** Narration from your own text-to-speech key (Gemini, OpenAI, OpenRouter, ElevenLabs or a server of your own; the lines you generate are sent to that provider): pick a voice, hear a pilot line first, then place the takes, duck the music and caption them from the voice. Story chapters can be narrated.
- **Design systems.** Save a project's look (colors, fonts, logo, motion) from scratch, from a project, a video or a website, and apply it to any project.
- **Several projects at once.** Projects open as tabs in one window; fork a project from its tab or its card, and attach other projects to a chat with `#` to reuse their material.
- **Research with licenses.** Agents can find and import outside material from trusted sources, and every import keeps its origin, author and license.
- **Render QA.** After a turn the result is rendered and checked for black or frozen picture, audio holes, layout problems and wrong footage, and the agents correct what they find.
- **One prompt, one checkpoint.** Every turn can be reverted as a whole.
- **A full manual editor.** Timeline, preview, inspector and code view work without the agents.

## Status

OpenVids is at an early stage.

- macOS 11 or later on Apple Silicon (no Intel build); Windows 10 or later on x64.
- Prebuilt downloads are on [GitHub Releases](https://github.com/bazodev/open-vids/releases/latest): a `.dmg` for macOS and an NSIS `*-setup.exe` for Windows; you can also build from source.
- The app checks GitHub Releases for updates and installs them on a button press; updates are verified with the project's updater signing key, not by OS code signing. Settings › General › Updates has a “Get beta versions” switch: beta builds (`x.y.z-beta.N`) arrive before the stable release and may be less stable; turning it off does not roll the app back.
- macOS builds are ad-hoc signed and not notarized, so macOS blocks the first launch (see [Install](#install)). Windows builds are unsigned, so SmartScreen warns about an unknown publisher at install/first launch.
- Rendering and thumbnails need Chrome and FFmpeg installed on the machine; OpenVids does not ship them. On Windows the app offers a download button that fetches the official gyan.dev FFmpeg essentials build (SHA-256 verified) into `%USERPROFILE%\.openvids\ffmpeg`; the order is `HYPERFRAMES_FFMPEG_PATH` / `HYPERFRAMES_FFPROBE_PATH` if you set them, then that downloaded copy, then an FFmpeg on `PATH`.
- The local Studio server is unauthenticated on loopback while a project is open. See [SECURITY.md](SECURITY.md).

## Install

### macOS

1. Download `OpenVids_<version>_aarch64.dmg` from the [latest release](https://github.com/bazodev/open-vids/releases/latest), open it and drag OpenVids to Applications.
2. Open OpenVids once. macOS says it cannot verify the developer: the app is not notarized. Open **System Settings → Privacy & Security**, scroll to Security and click **Open Anyway** next to OpenVids, then confirm. Alternatively, in Terminal: `xattr -dr com.apple.quarantine /Applications/OpenVids.app`.
3. Install [Google Chrome](https://www.google.com/chrome/) and FFmpeg (`brew install ffmpeg`, or the button OpenVids shows when FFmpeg is missing).

### Windows

1. Download `OpenVids_<version>_x64-setup.exe` from the [latest release](https://github.com/bazodev/open-vids/releases/latest) and run it (per-user install under `%LOCALAPPDATA%`). The installer bootstraps WebView2 if needed.
2. Windows SmartScreen warns about an unknown publisher because the build is not code-signed: click **More info → Run anyway**.
3. Install [Google Chrome](https://www.google.com/chrome/). For FFmpeg, either put `ffmpeg`/`ffprobe` on `PATH` or use the download button OpenVids shows when FFmpeg is missing (official gyan.dev essentials build with SHA-256 check, into `%USERPROFILE%\.openvids\ffmpeg`).

Later versions install from inside the app (the update button), without these steps.

## Build from source

Install the tools listed under [Requirements](#requirements), then:

```bash
git clone https://github.com/bazodev/open-vids.git
cd open-vids
bun install
bun run desktop:dev      # run the app in development mode
```

On Windows this needs the MSVC Build Tools (C++ workload), Rust stable, Bun, and a WebView2 runtime; see [CONTRIBUTING.md](CONTRIBUTING.md) and `apps/desktop/README.md`.

To build the application bundle (macOS: `OpenVids.app` and a `.dmg`; Windows: the NSIS `*-setup.exe`):

```bash
bun run desktop:build
```

### Models for the agents

Connect a model provider in **Settings → Models & Providers** by adding an API key; OpenVids keeps it in a private file in `~/.openvids/agent`. If you already use [oh-my-pi](https://github.com/can1357/oh-my-pi), Agent Chat also picks up the providers and sign-ins of your setup in `~/.omp/agent`; OpenVids never stores its own keys or sign-ins there. The agent library it uses may still refresh the sign-ins you made in oh-my-pi, and it keeps its caches and logs in that folder. Which model each agent uses is chosen in OpenVids settings. The Director is always on; the specialists are switched on or off in **Settings → Agents** and in the chat's Agents menu. The manual editor works without any of this.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md). Security problems are reported privately, as described in [SECURITY.md](SECURITY.md).

## Architecture

```text
OpenVids.app
  └─ Tauri 2 (apps/desktop/src-tauri)
       └─ sidecar: bun serve.mjs hyperframes/cli.js preview --json --no-open --foreground
            └─ local loopback Studio server (packages/cli embedded server)
                 ├─ Studio SPA (prebuilt packages/studio dist), incl. the Chat panel
                 ├─ /api (project files, render, media, history — full OS access)
                 ├─ /api/projects/:id/editing/*  editing capabilities for agents
                 ├─ /api/projects/:id/story/*    Story Graph, Review/Build compiler, card frames
                 ├─ /api/research/*, /api/projects/:id/research/*
                 │                               Asset Search policy, search/import with provenance
                 ├─ /api/projects/:id/qa/*       render QA: checks of rendered files, frames, reports
                 ├─ /api/projects/:id/agent/*    gateway ─► agent runtime (separate Bun process,
                 │                                          127.0.0.1 + per-launch token) ─► OMP ─► providers
                 └─ composition iframe, same-origin with the editor
```

The window loads Studio from the sidecar; the composition iframe stays same-origin with the editor so it can reach `contentDocument` directly. The sidecar is per-project and is reaped on quit (on macOS/Linux: SIGTERM grace, then SIGKILL of the process group; on Windows: the whole tree is supervised by a kill-on-close Job Object in `apps/desktop/src-tauri/src/proc.rs`, so quitting — or killing the app from Task Manager — reaps bun, Chrome and FFmpeg).

## Agent

The Chat panel talks to the OpenVids Agent Runtime (`packages/agent-runtime`), which is started lazily by the Studio server and never loaded into the browser. Its wire model is `packages/agent-protocol`.

- **Director + specialists** — the Director plans, delegates to enabled specialists (Editor, Vision, Motion Designer, Research, Audio) and can hand micro-tasks to Jev. Models and thinking are set per agent (globally in `~/.openvids/agent`, or per chat).
- **Editing tools** — agents build the video through OpenVids capabilities served by the Studio server: `inspect_project`, `inspect_timeline`, `edit_timeline` (atomic batches: add/remove/move/trim/split clips, arrange tracks, text, registry components, caption presets, audio levels/fades), `browse_presets`, `render_video`. The Editor owns timeline edits. Edits land in the project files, so the live timeline and preview update while the agent works.
- **Long-form analysis** — for long recordings the Studio server keeps durable, per-file analysis in `.hyperframes/analysis/`: transcript with word timestamps (local whisper.cpp or Parakeet), speaker map (sherpa-onnx diarization), pauses, shots with black/frozen-picture detection, take issues (retakes, false starts, fillers), draft segments, Vision notes and cut plans. Agents use it through `analyze_media`, `read_analysis`, `read_transcript`, `save_segments`, `inspect_frames` (Vision looks only at selected frames), `save_vision_notes`, `plan_cut` and `build_rough_cut`; the analysis is reused across turns and recomputed only when the source file (or the analysis method) changes.
- **Long-form uploads** — Studio sends one file per request and the Studio server streams the multipart body straight to a staging file, so a multi-hour 4K master is limited by disk space, not by the app's memory. There is no default per-file ceiling beyond free disk space; set `OPENVIDS_MAX_UPLOAD_BYTES` (or `HYPERFRAMES_MAX_UPLOAD_BYTES`) to a byte count only if you want to impose one.
- **Bounded native renderer** — a project with a `native/scene.json` shows a **Native scene** card in the Renders panel. It renders through `openvids-render-native`, a Rust process that decodes only the active layers, composites one frame at a time and pipes it to FFmpeg, so memory stays flat however long the video is. The desktop build stages the binary; HTML/GSAP projects keep the browser renderer until they are converted. Scene format and limits: `native/README.md`.
- **Render acceleration** — Studio and agent renders use the same fast path as the CLI: Chrome probes for the hardware GPU (`browserGpuMode: "auto"`; Metal on Apple Silicon, D3D11 on Windows, SwiftShader fallback), FFmpeg uses the platform's hardware H.264/HEVC encoder when available, and extracted source frames are cached in `~/.openvids/render-cache` (16 GiB; `OPENVIDS_RENDER_CACHE_DIR`, `OPENVIDS_RENDER_CACHE_MAX_MB=0` disables it). The verified parallel fast-capture path pins 2 workers on a 16 GB Mac and 3 at 24 GB or more (`HF_DE_PARALLEL_WORKERS` overrides). Each worker gets a 4-minute session-init deadline, because a cold or tween-heavy composition can legitimately spend longer than the 30-second frame deadline loading the page and its timelines (`HF_DE_PARALLEL_SESSION_INIT_TIMEOUT_MS` overrides; `0` disables it). Set `OPENVIDS_RENDER_ACCELERATION=0` to restore the old software path; the Studio log prints one `[Studio] render perf:` line with capture, encode and extract times. The Export panel's **Fast capture** card answers whether the active composition can take this path and lists the source blockers (raw `requestAnimationFrame`, iframes, 3D or blend effects, CSS filters/animations, GSAP tweens of compositor-only properties, a background image behind the root, or a supersampling output) with file and line; **Fix with AI** hands those blockers to the composition agent as a repair request.
- **Research, sources and licensing** — only the Research specialist searches outside the project (`search_assets`, `inspect_url`, `import_asset`, `resolve_missing_asset`), and only through the Studio server, which enforces the global Asset Search policy (`Trusted sources only` — the built-in sources and the user's own websites — or `Any source`). Built-in sources: Wikimedia Commons, Openverse, NASA Image and Video Library, Internet Archive, NASA Scientific Visualization Studio, The Met, Art Institute of Chicago, Cleveland Museum of Art, SMK, Wellcome Collection, ccMixter and Iconify, plus Pexels, Pixabay, Flickr, Freesound and Smithsonian Open Access, which search only once you add your own free API key in Settings › Asset Search (keys stay on your computer, in `~/.openvids/research/api-keys.json`, and are sent only to that source). Imports land in `assets/research/` with provenance (original URL, source, author, license, license URL and confidence, retrieval time and agent) in `.hyperframes/research/provenance.json`; the Sources & Licenses panel shows it, unknown or restricted licenses are warned about on export (never blocked), and Story Missing Asset nodes are resolved with what Research imports ("Find missing material"). **Music:** ask for a royalty-free or non-copyrighted music bed and the agents search the audio sources (ccMixter, Openverse, Internet Archive, Wikimedia Commons, and Freesound once you add your key) with `licenseStatuses: ["clear", "attribution"]`, so unknown and restricted (non-commercial or no-derivatives) tracks are filtered out before they are offered. They import the track with its provenance, then edit it on the timeline (trim, split, 1–2 s fades, volume 0.2–0.4 and ducking under speech). All-rights-reserved tracks are never used.
- **Render QA and Execution Quality** — after an agent turn changes the project, the runtime renders a preview and checks the rendered file: deterministic checks on the Studio server (black/frozen picture, audio holes and silence, flash clips, gaps, clips past their media, cuts inside a word, caption/text collisions and out-of-frame layout) plus Vision's review of rendered frames (content fit, wrong B-roll). While fixable issues remain the Director delegates corrections and the next pass re-renders and re-checks — at most the chat's pass limit (Execution Quality Fast / Balanced / Best / Custom, default 2 passes, 0–5). Each pass is a durable report in `.hyperframes/qa/reports/`; the chat shows a Render QA card with fixed / persisting / new issues.
- **One prompt = one checkpoint** — every file an agent changes during a turn is recorded in project history as that turn; **Revert this turn**, Stop and crash recovery undo the whole edit (QA corrections and imported assets with their provenance included; the download cache stays). Renders in `renders/` and QA reports are kept; a report of a reverted state reads "outdated".

Details: `packages/agent-runtime/README.md`.

## Usage statistics

The desktop app sends anonymous usage statistics so we can see how many people use OpenVids, and on which versions and systems.

- **Sent** — that the app started, a heartbeat every few minutes while it is open, and that it closed, each with the app version, OS, architecture, UI language, whether the main window is in focus, and a random installation id. When you turn statistics off, one last request (`telemetry_disabled`) says so; it carries no installation id.
- **Never sent** — names or paths of files and projects, project content, chat or prompt text, URLs, API keys, error messages.
- **Turning it off** — Settings › General › **Share anonymous usage statistics**, or `DO_NOT_TRACK=1` / `OPENVIDS_TELEMETRY=0` in the environment. After that nothing is sent except the one opt-out request above.

## Bug reports

Help › **Report a Problem…** opens a window that does not block the editor: you can keep working, move it anywhere and attach screenshots.

- **Public** — your text and screenshots become an issue in this repository, so a screenshot shows whatever was on screen.
- **Private** — the optional email and the app log attached to the report. Keys, tokens, email addresses and your user name are removed from the log before it leaves your computer.
- **Also attached** — app version, operating system and its version (where the system reports one), architecture, UI language, FFmpeg version and the names of the AI providers and models you selected (never keys).
- **Reporter id** — a random id, separate from the statistics installation id, is stored on your computer the first time you send a report and goes with every report, so reports from one computer can be linked to each other. It is not shared with the statistics.
- **Turning it off** — reports are sent only when you press Send. The statistics setting and `DO_NOT_TRACK` do not apply to them; to send none, don't use **Report a Problem…**.

## Requirements

- [Bun](https://bun.sh) (package manager and the sidecar JS runtime)
- Rust stable toolchain (Tauri builds; `desktop:check` runs `cargo check`). On Windows: the MSVC Build Tools (C++ workload) plus a WebView2 runtime (the installer bootstraps it).
- Node.js 22+, FFmpeg + ffprobe on PATH, and a Chrome the CLI can drive (`bun packages/cli/src/cli.ts doctor` reports all of these; see `packages/cli/src/commands/doctor.ts` and `packages/cli/src/browser/preflight.ts`). On Windows FFmpeg may instead come from the app's download button (`%USERPROFILE%\.openvids\ffmpeg`).
- Long-form analysis: `whisper-cli` (`brew install whisper-cpp` on macOS; the CLI installs it when possible) and its model are fetched on first use; the diarization runtime and models download into `~/.cache/hyperframes/` on first use

## Commands

```bash
bun install              # install workspace dependencies
bun run build            # build all packages (CLI bundle embeds the Studio SPA)
bun run desktop:dev      # Tauri dev window (Studio via Vite, no sidecar)
bun run desktop:stage    # assemble apps/desktop/runtime (gitignored)
bun run desktop:build    # build + stage + tauri build (.app + .dmg on macOS, NSIS setup on Windows)
bun run desktop:check    # cargo check for the Tauri shell
bun run lint             # workspace checks + oxlint + skills lint
bun run typecheck        # typecheck every workspace
bun run test             # unit tests across workspaces
```

## Repo layout

- `apps/desktop/` — Tauri shell (`src-tauri/`), staging scripts, `sidecar/serve.mjs` launcher
- `packages/cli/` — CLI incl. `preview` (the embedded Studio server), local `render`, media, browser
- `packages/producer/`, `packages/engine/` — local render pipeline (Chrome capture + FFmpeg encode + audio mix)
- `packages/studio/`, `packages/studio-server/` — editor UI (incl. Chat panel) and its HTTP API (incl. the agent gateway and the editing service)
- `packages/agent-protocol/`, `packages/agent-runtime/` — agent wire model; agent runtime process (chats, turns, checkpoints, orchestration, editing tools, OMP adapter)
- `packages/core/`, `packages/parsers/`, `packages/lint/`, `packages/player/`, `packages/sdk/`, `packages/shader-transitions/` — composition contract, adapters, web component
- `registry/` — installable blocks, components, examples
- `skills/` + `skills-manifest.json` — agent skill definitions and their content hashes
- `themes/` — shared design tokens

## Conventions

Read `AGENTS.md` before making changes: Bun (never pnpm/npm), oxlint/oxfmt, no `any`/`as T`, deterministic rendering.

## License

Apache-2.0 — see [LICENSE](LICENSE) and [NOTICE](NOTICE). Copyright 2026 The OpenVids Authors. OpenVids is derived from an initial HyperFrames snapshot (Copyright 2026 HeyGen, Inc., Apache-2.0) and is not affiliated with HeyGen; prior-art and third-party attributions live in [CREDITS.md](CREDITS.md).
