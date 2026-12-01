/**
 * Git's rules for ref names (`git check-ref-format`), applied to every ref a
 * caller names before any backend reads it. A backend that stores refs as
 * files or keys must never see `..`, empty segments, or other forms that
 * could reach a ref outside the one named.
 */
export function isValidRefName(ref: string): boolean {
  if (!ref || ref === "@" || ref.endsWith("/") || ref.endsWith("."))
    return false;
  // A name that starts with a dash reads as an option to every command.
  if (ref.startsWith("-")) return false;
  if (ref.includes("..") || ref.includes("//") || ref.includes("@{"))
    return false;
  // Control characters, space, and git's reserved punctuation.
  for (const char of ref) {
    const code = char.charCodeAt(0);
    if (code <= 0x20 || code === 0x7f || "~^:?*[\\".includes(char))
      return false;
  }
  return ref
    .split("/")
    .every(
      (segment) =>
        segment.length > 0 &&
        !segment.startsWith(".") &&
        !segment.endsWith(".lock"),
    );
}

/** A ref name that fails git's rules. */
export class InvalidRefNameError extends Error {
  constructor(ref: string) {
    super(`Invalid ref name: ${JSON.stringify(ref)}`);
    this.name = "InvalidRefNameError";
  }
}

export function assertValidRefName(ref: string): void {
  if (!isValidRefName(ref)) throw new InvalidRefNameError(ref);
}

/**
 * A name `resolveRef` may be given: `HEAD`, a full commit id, or a valid
 * branch or full ref name.
 */
export function assertResolvableRef(ref: string): void {
  if (ref === "HEAD" || /^[0-9a-f]{40}$/.test(ref)) return;
  assertValidRefName(ref);
}

const OBJECT_ID = /^[0-9a-f]{40}$|^[0-9a-f]{64}$/;

/** Whether a value is a full object id: 40 or 64 lower-case hex digits. */
export function isObjectId(value: string): boolean {
  return OBJECT_ID.test(value);
}

/**
 * Refuse anything but a full object id where one is passed to Git: an id is
 * never a ref name, a path, a revision expression, or an option.
 */
export function assertObjectId(value: string): void {
  if (!OBJECT_ID.test(value))
    throw new Error(`Invalid object id: ${JSON.stringify(value.slice(0, 80))}`);
}

/**
 * Refuse a value Git would read as an option where a path, an address or a
 * revision is meant. Commands also mark where their options end (see
 * {@link revisionThenPaths}); this makes the refusal plain where it is not
 * a Git error.
 */
export function assertNotOption(value: string): void {
  if (value.startsWith("-") || /[\n\0]/.test(value))
    throw new Error(
      `${JSON.stringify(value.slice(0, 80))} cannot be passed to Git as a value`,
    );
}

/**
 * A revision as `git checkout` and `git reset` take it: the revision, then
 * `--`, which says that what came before is a revision and never a path.
 *
 * How a value reaches Git, so that none is read as an option. There are two
 * forms, and which one a command takes is a fact about Git, checked by
 * running each command on Git 2.32 (the oldest Work supports) and later:
 *
 * - `--end-of-options` before the values, for every command that honours
 *   it on Git 2.32: `log`, `rev-parse`, `for-each-ref`, `update-ref`,
 *   `branch`, `diff`, `fetch`, `push`, `ls-remote`, `remote`.
 * - The revision followed by `--`, for `checkout` and `reset`. Before Git
 *   2.43.1 these two read the marker as the revision itself and fail
 *   (`'--end-of-options' is not a commit`), and that is the Git of Debian
 *   12, Ubuntu 22.04 and 24.04, and older Xcode. Nothing precedes the
 *   revision to stop it reading as an option, so it is refused here when
 *   it starts with a dash.
 *
 * A new command with the marker is run on Git 2.32 before it is trusted.
 */
export function revisionThenPaths(revision: string): [string, "--"] {
  assertNotOption(revision);
  return [revision, "--"];
}
