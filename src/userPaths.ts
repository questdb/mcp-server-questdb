import { homedir } from "node:os"
import { delimiter, isAbsolute, join, resolve, sep } from "node:path"

// A path the user wrote in an option or a variable. A shell keeps a leading ~
// inside quotes or after `=`, so it is expanded here. Without `base`, a relative
// path starts at the current folder, which only then has to exist.
export const resolveUserPath = (
  path: string,
  base = "",
  home = homedir(),
): string =>
  resolve(
    base,
    path === "~" || path.startsWith("~/") || path.startsWith(`~${sep}`)
      ? join(home, path.slice(1))
      : path,
  )

// The folders of a PATH value. Relative ones count only for a caller that
// names the folder they start from, "" for the current one, and never on
// Windows, so that a lookup cannot run a file of the current folder there. They
// are skipped when the current folder was deleted. Windows also allows quotes
// around a folder, which keep a `;` in its name.
export const pathFolders = (path = "", cwd?: string): string[] => {
  const isWindows = process.platform === "win32"
  const folders = isWindows
    ? (path.match(/(?:"[^"]*"|[^;])+/g) ?? []).map((f) => f.replaceAll('"', ""))
    : path.split(delimiter)
  return folders.flatMap((folder) => {
    if (isAbsolute(folder)) return [folder]
    if (!folder || cwd === undefined || isWindows) return []
    try {
      return [resolve(cwd, folder)]
    } catch {
      return []
    }
  })
}
