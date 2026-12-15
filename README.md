# DSH FreeHand

Shell-first FreeHand agent preset bundle for DeepSeek Harness.

> [!NOTE]
> On DSH `0.2.2-rc.5` or `0.3.0-rc.2`, install the package directory or packed tarball with `dsh plugin --profile <profile> add <path>`, restart DSH, and select **FreeHand** in a new session.

> [!WARNING]
> This preset is disabled on Windows and executes Bash commands under your active DeepSeek Harness sandbox and approval settings.

## Features

FreeHand combines a minimal runtime prompt and a single `bash` tool with native DeepSeek Harness services for skills, usage meters, context checkpoints, image viewing, and compaction.

- **Single-tool execution**: Restricts the model tool surface to per-call `bash` with configurable timeouts while keeping DeepSeek Harness permission controls intact.
- **Workspace context and meter**: Injects DSH `AGENTS.md` instructions and model-invocable skill paths on session start, and posts collapsible usage meter notices on new user turns, after context edits, or when context occupancy crosses 75% or 90%.
- **Model-managed checkpoints**: Lets the model replace older completed turns or earlier contiguous steps in the active turn with a compact summary via a structured Bash heredoc while preserving system messages, user boundaries, and the underlying session log.
- **Bash image viewing**: Validates PNG, JPEG, WebP, and GIF magic bytes from the marked `base64` command and admits small local images as native DeepSeek Harness attachments.
- **Manual and overflow compaction**: Disables fixed-threshold auto-compaction while providing idle-time `/compact` plus model-free pruning and bounded retry recovery on `CONTEXT_WINDOW_EXCEEDED`.

## References

- [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)
- [FreeHand](https://github.com/microsoft/FreeHand)
