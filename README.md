# DSH FreeHand

Shell-first FreeHand agent preset bundle for DeepSeek Harness.

> [!NOTE]
> On DSH `0.2.2-rc.5` or `0.3.0-rc.2`, install the package directory or packed tarball with `dsh plugin --profile <profile> add <path>`, restart DSH, and select **FreeHand** in a new session.

> [!WARNING]
> This preset is disabled on Windows and executes Bash commands under your active DeepSeek Harness sandbox and approval settings.

## Features

FreeHand combines a minimal runtime prompt and a single `bash` tool with native DeepSeek Harness services for skills, context checkpoints, image viewing, compaction, and safe plugin teardown.

- **Single-tool execution**: Restricts the model tool surface to per-call `bash` with configurable timeouts while keeping DeepSeek Harness permission controls intact.
- **Workspace instructions and skills**: Loads DSH `AGENTS.md` instructions, tracks directory-scoped model-invocable skill paths for Bash reads, and injects explicit `/skill-name` composer invocations natively.
- **Model-managed checkpoints**: Lets the model replace older completed turns or earlier contiguous steps in the active turn with a compact summary via a structured Bash heredoc while preserving system messages, user boundaries, and the underlying session log.
- **Bash image viewing**: Validates PNG, JPEG, WebP, and GIF magic bytes from the marked `base64` command—including full Bash spill files for larger screenshots—and admits them as native DeepSeek Harness attachments.
- **Manual and overflow compaction**: Disables fixed-threshold auto-compaction while providing idle-time `/compact` plus model-free pruning and bounded retry recovery on `CONTEXT_WINDOW_EXCEEDED`.
- **Safe preset fallback**: Automatically resets a saved `freehand` default and switches open blank sessions back to a healthy preset when the plugin or preset row is disabled.

## References

- [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)
- [FreeHand](https://github.com/microsoft/FreeHand)
