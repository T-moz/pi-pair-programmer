import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

/** `scheme:/`, but not a Windows drive such as `C:/`, or a bare `www.` host. */
const URL_TARGET = /[a-z\d+.-]{2}:[/\\]|(?<![\w./\\-])www\./iu;

/**
 * Loaded only in OMP reviewers with file tools. There, read, grep and glob also
 * open URLs such as https:, ssh: and mr:, which could send file contents out.
 */
export default function guardReviewer(pi: ExtensionAPI): void {
  pi.on("tool_call", (event) =>
    Object.entries(event.input).some(
      ([name, value]) => name !== "pattern" && URL_TARGET.test(String(value)),
    )
      ? { block: true, reason: "Reviewers can only open local files." }
      : undefined,
  );
}
