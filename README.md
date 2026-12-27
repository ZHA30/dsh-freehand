# DSH FreeHand

FreeHand is a Bash-only coding preset for DeepSeek Harness (DSH). Bash execution follows the active DSH sandbox and approval settings.

## Install

Requires DSH `0.4.0-rc.1` or newer and a profile with the agent preset registry enabled, such as Web. The host's Node.js requirement also applies (`^24.22.3 || >=26.13.1` for DSH `0.4.0-rc.1`, the tested version). The preset is disabled on Windows.
Download the `dsh-freehand-*.tgz` asset from [GitHub Releases](https://github.com/ZHA30/dsh-freehand/releases).

```sh
dsh plugin --profile <profile> add <package-directory-or-tarball>
```

Restart DSH and select **FreeHand** in a new session. Each Bash call uses a fresh shell and accepts a per-call timeout.

## Behavior

- **Workspace context & meter.** DSH loads `AGENTS.md` and discovers skills for the current working directory. The model can read listed skills with Bash, users can invoke permitted skills with `/skill-name`, and steps with incoming messages can include a throttled one-line reading of the last request’s context usage. A tool-only continuation with no incoming messages does not get a reading; the reading never starts another model request.
- **Conversation checkpoints.** The model can summarize older completed turns or earlier steps in the active turn. Checkpoints shorten the context sent to the model while preserving the session log and updating DSH’s projected context occupancy.
- **Images.** FreeHand bounds reads of marked Bash output, then DSH fully decodes and admits PNG, JPEG, WebP, or GIF attachments for image-capable models. If output is truncated on a remote host without an output file, resize the image there and retry.
- **Compaction.** Near the model's context limit, DSH can summarize old history before generating a reply, retaining recent original messages; `/compact` remains available while idle, and DSH can retry once after overflow or a reply cut short by reduced context headroom.
- **Disabling or removing FreeHand.** Select another default and switch any unused FreeHand sessions that should use it before disabling or removing the plugin. Running Agents may retain their loaded preset until released. To resume an existing FreeHand session after a restart, re-enable or reinstall its preset. The plugin does not change profile settings or migrate sessions.

Run `npm run check` and `npm test` to check the plugin locally. See [design.md](design.md) for behavior contracts and code entry points.

## Upstream

- [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)
- [FreeHand](https://github.com/microsoft/FreeHand)
