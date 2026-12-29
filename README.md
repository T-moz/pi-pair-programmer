<a id="top"></a>

<div align="center">

# 🧑‍💻 Pi Pair Programmer

**Background code review for [Pi](https://pi.dev/docs/extensions) and [OMP](https://omp.sh/docs/extension-authoring).**

[![CI](https://github.com/T-moz/pi-pair-programmer/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/T-moz/pi-pair-programmer/actions/workflows/ci.yml)
[![Coverage: 100%](https://img.shields.io/badge/coverage-100%25-brightgreen)](vitest.config.ts)
[![npm version](https://img.shields.io/npm/v/pi-pair-programmer)](https://www.npmjs.com/package/pi-pair-programmer)
[![npm downloads](https://img.shields.io/npm/dm/pi-pair-programmer)](https://www.npmjs.com/package/pi-pair-programmer)
[![Node](https://img.shields.io/node/v/pi-pair-programmer)](package.json)
[![TypeScript](https://img.shields.io/badge/types-TypeScript-3178c6)](tsconfig.json)
[![License](https://img.shields.io/npm/l/pi-pair-programmer)](LICENSE)

[**Why**](#-why) · [**Install**](#-install) · [**Use**](#-use) · [**How it works**](#-how-it-works)

<br />

![Pi Pair Programmer workflow: coding agent writes code, focused reviewers filter findings, then the agent accepts or rejects feedback before continuing](assets/pair-programmer-overview.png)

</div>

---

## 🤔 Why

> **Coding with AI adds entropy to a codebase.**
> Agents optimize for local correctness instead of thinking about the global system. They repeat code and reinvent the wheel.

Turn-by-turn static analysis is necessary but not sufficient.
Code review happens too late in the code production pipeline.

<p align="center">
  <img src="assets/cost-to-fix.svg" alt="Cost to fix rises from standards and static analysis to PR checks, AI PR review, and human PR review; Pi Pair Programmer reviews right after each write" />
</p>

This extension lets you run multiple highly specialized reviewers, each focused on a specific concern, to catch issues static analysis cannot detect, as soon as code is generated. Without bloating the context window, thanks to a Jev-based filter that removes inherited and duplicate findings.

---

## 📦 Install

Install the published [npm package](https://www.npmjs.com/package/pi-pair-programmer).

<table>
<tr>
<th>With Pi</th>
<th>With OMP</th>
</tr>
<tr>
<td>

```sh
pi install npm:pi-pair-programmer
```

</td>
<td>

```sh
omp install pi-pair-programmer
```

</td>
</tr>
</table>

Restart Pi or OMP after installation to load the extension.

🔑 For the Jev filter, set your TypeSafe API key before starting Pi or OMP:

```sh
export TYPESAFE_API_KEY="your-api-key"
```

> [!NOTE]
> Without it, reviews still run, but only exact duplicate findings are filtered.

---

## 🧭 Use

Reviews are on by default. After each successful `write` or `edit`, reviewers run in the background. At the end of each turn, files changed another way, such as `sed -i` in `bash`, are reviewed too (in git repositories, up to 20 files per repository and turn). The coding agent must accept or reject each finding with a reason. To check a finding, it can first read and search files with the built-in tools; every other tool stays blocked until it decides. Only accepted findings appear in your transcript.

Pi subagents started with [pi-subagents](https://github.com/nicobailon/pi-subagents) load the extension too, whatever their working directory. Sessions without a UI, such as subagents and `pi -p`, wait for running reviews before they finish, so findings are always decided.

> [!IMPORTANT]
> A session whose tool allowlist leaves out `pair_programmer_decide` turns reviews off with a warning. Built-in pi-subagents agents such as `worker` have an allowlist, so add the tool through `subagents.agentOverrides.<agent>.tools`. Otherwise the parent session reviews the subagent's changes at the end of its turn.

| Command                 | Action                                                                                              |
| ----------------------- | --------------------------------------------------------------------------------------------------- |
| `/pair-programmer`      | Toggle reviews.                                                                                     |
| `/pair-clear`           | Cancel reviews and clear all findings.                                                              |
| `/pair-stats`           | View review activity, findings, tokens, and estimated costs on demand; missing usage stays unknown. |
| `/pair-coverage [file]` | List workspace reviewers or check which rules match an existing file.                               |

In RPC clients such as [T3 Code](https://github.com/pingdotgg/t3code), which hide extension messages, Pi Pair Programmer reports through notifications and status instead: accepted findings appear as notifications, the status shows running reviews and findings left to decide, decision results name the finding and its location, and `/pair-stats` prints as a notification.

The default reviewer uses your current model and asks: _“Does it add entropy?”_ Pi warns when it applies. To change the prompt, model, or files reviewed, create `pair-programmer.reviewers.json` in your working directory or any folder above it, up to the git root:

```json
{
  "reviewers": [
    {
      "model": "current",
      "prompt": "Does this code add entropy?",
      "include": ["**/*.dart"],
      "exclude": ["**/*.g.dart", "**/*_test.dart"]
    },
    {
      "model": "current",
      "prompt": "Does this code reinvent the wheel instead of reusing code or a library?",
      "include": ["**/*.dart"],
      "exclude": ["**/*.g.dart", "**/*_test.dart"]
    }
  ]
}
```

Use `current` or a `provider/model` identifier. File patterns are relative to the folder that holds the configuration; exclusions take precedence. Add entries for more reviewers.

### Review several repositories from one session

To reuse your existing reviewers in other checkouts, add `additionalRoots` alongside `reviewers` in the session's `pair-programmer.reviewers.json`:

```json
{
  "additionalRoots": ["../app", "../backend"],
  "reviewers": [
    {
      "model": "current",
      "prompt": "Check for regressions.",
      "include": ["src/**/*.ts", "api/**/*.py"],
      "exclude": ["**/*.test.ts", "**/test_*.py"]
    }
  ]
}
```

The same patterns apply independently in the session project and each listed Git root. For example, `src/**/*.ts` matches both `src/main.ts` and `../app/src/main.ts`. Keep `../` out of the globs. List each checkout by its actual Git root, relative to the configuration folder, using a normalized path starting with `../`. Symlinks and wildcards do not extend coverage. Reload after changing the session configuration.

**Local rules win.** For an external `write` or `edit`, the nearest configuration from the file's folder up to its Git root replaces the shared reviewers. An empty list, an exclusion, or an invalid local configuration never falls back to the session's reviewers. Only the session configuration can add roots.

Without a local configuration or an entry in `additionalRoots`, external edits stay unreviewed. The first successful edit warns once per checkout (per folder outside Git). The default reviewer never applies there.

The end-of-turn scan for shell changes covers the session project and every Git root listed in `additionalRoots`, compared with their state when the session started. It does not cover other checkouts, even those with a local configuration.

Use `/pair-coverage` to see which checkouts share the session's reviewers and which have their own. Use `/pair-coverage ../app/src/main.ts` to check an existing file without starting a review. RPC clients receive the report as a notification.

### Reviewer tools

Reviewers have no tools by default: each one sees only the changed file. Add an optional `tools` list to let a reviewer check more, either the rest of the repository or the web:

```json
{
  "model": "current",
  "prompt": "Does this change add an export that nothing in the repository uses?",
  "include": ["**/*.ts"],
  "exclude": [],
  "tools": ["read", "grep", "find", "ls"]
}
```

- **File tools:** `read`, `grep`, `find` and `ls` let a reviewer check other files before it reports something. It runs at the root of the reviewed file's repository, including for files in other checkouts. Findings still point to the reviewed file. On OMP, `find` and `ls` both become `glob`.
- **`web_search`:** lets a reviewer look up facts such as current library APIs. OMP has it built in. Pi needs an extension that registers it, such as [pi-web-access](https://www.npmjs.com/package/pi-web-access), so only these reviewers load your installed extensions. They can still only use the tools you list.

Reviewers never get `bash`, `edit` or `write`. Reviews that use tools take longer and cost more, and every review stops after 90 seconds. Give tools only to reviewers that need them.

> [!WARNING]
> File tools are read-only, but not confined to the repository: like your coding agent, a reviewer can open any file your account can read, including `.env` files, and what it reads goes to the reviewer's model provider. To keep it from sending files anywhere else, a reviewer cannot combine file tools with `web_search`, and its file tools cannot open URLs on OMP.

> [!TIP]
> Diagnostics stay in files, never the terminal: OMP uses its native logs; Pi uses `~/.pi/agent/logs/pair-programmer/` (or `$PI_CODING_AGENT_DIR/logs/pair-programmer/`).

---

## 🔍 How it works

<p align="center">
  <img src="assets/pair-programmer-workflow.svg" alt="Review workflow: background reviewers, Jev filters, and the accept/reject gate" />
</p>

<div align="center">

<sub>Released under the [MIT License](LICENSE) · [Contributing](CONTRIBUTING.md) · [Security](SECURITY.md)</sub>

<a href="#top">⬆ Back to top</a>

</div>
