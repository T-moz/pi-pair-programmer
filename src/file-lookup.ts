/** Built-in tools of Pi and OMP that only read files. */
const LOOKUP_TOOLS = new Set(["read", "grep", "find", "ls", "glob"]);

const WINDOWS_DRIVE = /^[a-z]:(?=[/\\])/i;
const LINE_SELECTOR = /^(?:raw|[-+,\d]+)$/i;

/** OMP opens `www.` entries as web pages and decodes JSON-escaped colons. */
const HIDDEN_ADDRESS = /(?:^|[^\w./\\-])www\.|\\u003a/i;

/**
 * Allows colons only in a Windows drive and in line selectors such as `:10-20`
 * or `:raw`. Any other colon can start an OMP address (`xd://`, `ssh:/`,
 * `urn:x`), which may do more than read a file.
 */
function isFilePath(value: unknown): boolean {
  if (value === undefined) return true;
  if (typeof value !== "string" || HIDDEN_ADDRESS.test(value)) return false;
  const [, ...selectors] = value.trim().replace(WINDOWS_DRIVE, "").split(":");
  return selectors.every((selector) => LINE_SELECTOR.test(selector));
}

/** Whether a call to a built-in tool of this name can only read files. */
export function looksUpFiles(
  toolName: string,
  input: Record<string, unknown>,
): boolean {
  return (
    LOOKUP_TOOLS.has(toolName) &&
    isFilePath(input["path"]) &&
    isFilePath(input["paths"])
  );
}
