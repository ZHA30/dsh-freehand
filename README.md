# DSH FreeHand

FreeHand is a Bash-only coding preset for DeepSeek Harness (DSH). Bash execution follows the active DSH sandbox and approval settings.

## Install

Requires DSH `^0.4.0-alpha.2` and Node.js `24.9.0` or newer. The current implementation is verified on DSH `0.4.0-rc.1`. The preset is disabled on Windows.
Download the `dsh-freehand-*.tgz` asset from [GitHub Releases](https://github.com/ZHA30/dsh-freehand/releases).

```sh
dsh plugin --profile <profile> add <package-directory-or-tarball>
```

Restart DSH and select **FreeHand** in a new session. Each Bash call uses a fresh shell and accepts a per-call timeout.

## Behavior

- **Workspace context & meter.** DSH loads `AGENTS.md` and discovers skills for the current working directory. The model can read listed skills with Bash, users can invoke permitted skills with `/skill-name`, and actual model requests can include a throttled one-line reading of the last request’s context usage. The reading never starts another model request.
- **Conversation checkpoints.** The model can summarize older completed turns or earlier steps in the active turn. Checkpoints shorten the context sent to the model while preserving the session log and updating DSH’s projected context occupancy.
- **Images.** FreeHand bounds reads of marked Bash output, then DSH fully decodes and admits PNG, JPEG, WebP, or GIF attachments for image-capable models. If output is truncated on a remote host without an output file, resize the image there and retry.
- **Compaction.** Run `/compact` while idle. Fixed-threshold compaction is off. On context overflow, FreeHand retries at most once by default, after a durable context replacement.
- **Preset fallback.** Disabling FreeHand resets a saved FreeHand default and moves eligible blank sessions to another available preset.

Run `npm run check` and `npm test` to check the plugin locally. See [design.md](design.md) for behavior contracts and code entry points.

## Upstream

- [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)
- [FreeHand](https://github.com/microsoft/FreeHand)
