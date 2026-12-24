import { randomUUID } from "node:crypto"
import { execFileSync } from "node:child_process"
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
  type Stats,
} from "node:fs"
import { homedir } from "node:os"
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from "node:path"
import lockfile from "proper-lockfile"
import { applyEdits, modify, parse, type ParseError } from "jsonc-parser"

const readJsonText = (path: string): string => {
  try {
    return readFileSync(path, "utf8")
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return "{}"
    throw new Error(`Could not read Gemini CLI settings at ${path}.`, {
      cause: err,
    })
  }
}

const jsonObject = (
  path: string,
  text = readJsonText(path),
): Record<string, unknown> => {
  const errors: ParseError[] = []
  const value: unknown = parse(text, errors)
  if (
    errors.length ||
    !value ||
    typeof value !== "object" ||
    Array.isArray(value)
  )
    throw new Error(
      `Could not read Gemini CLI settings at ${path}. Check that the file contains a valid JSON object.`,
    )
  return value as Record<string, unknown>
}

const realPath = (location: string): string =>
  existsSync(location) ? realpathSync(location) : resolve(location)

const normalized = (location: string): string => {
  const absolute = resolve(location)
  return process.platform === "win32" ? absolute.toLowerCase() : absolute
}

const canonical = (location: string): string => normalized(realPath(location))

type WorkspaceTrust = "trusted" | "denied" | "unknown"

const folderRule = (
  workspace: string,
  file: string,
  entries = jsonObject(file),
): WorkspaceTrust => {
  const target = canonical(workspace)
  let longestMatch = -1
  let trust: WorkspaceTrust = "unknown"
  const rules = new Map<string, unknown>()
  for (const [key, rule] of Object.entries(entries)) {
    if (
      rule !== "TRUST_FOLDER" &&
      rule !== "TRUST_PARENT" &&
      rule !== "DO_NOT_TRUST"
    )
      throw new Error(
        `Invalid Gemini CLI folder trust rule in ${file}. Check the trust setting for ${key}.`,
      )
    rules.set(normalized(resolve(workspace, key)), rule)
  }
  for (const [path, rule] of rules) {
    const base = canonical(rule === "TRUST_PARENT" ? dirname(path) : path)
    const child = relative(base, target)
    if (isAbsolute(child) || child === ".." || child.startsWith(`..${sep}`))
      continue
    // Gemini ranks the original rule path, including for TRUST_PARENT.
    if (path.length > longestMatch) {
      longestMatch = path.length
      trust = rule === "DO_NOT_TRUST" ? "denied" : "trusted"
    }
  }
  return trust
}

const folderTrustSetting = (path: string): boolean | undefined => {
  const { security } = jsonObject(path)
  if (!security || typeof security !== "object" || !("folderTrust" in security))
    return
  const setting = security.folderTrust
  if (!setting || typeof setting !== "object" || !("enabled" in setting)) return
  return typeof setting.enabled === "boolean" ? setting.enabled : undefined
}

const systemSettingsPath = (): string => {
  if (process.platform === "darwin")
    return "/Library/Application Support/GeminiCli/settings.json"
  if (process.platform === "win32")
    return "C:\\ProgramData\\gemini-cli\\settings.json"
  return "/etc/gemini-cli/settings.json"
}

// Gemini ignores a managed policy if the file or its ancestors can be
// changed by an unprivileged user. In particular such a file cannot turn
// folder trust off. Check both sides of symlinks as Gemini does.
const managedSetting = (file: string): boolean | undefined => {
  if (!existsSync(file)) return
  const paths = new Set<string>()
  for (const start of [resolve(file), realpathSync(file)]) {
    let path = start
    while (true) {
      const parent = dirname(path)
      if (parent === path && process.platform === "win32") break
      paths.add(path)
      if (parent === path) break
      path = parent
    }
  }
  if (process.platform === "win32") {
    // Pass path data on stdin. No user-controlled input is part of the script.
    const script = `
      $ErrorActionPreference = 'Stop'
      function AdminSid($sid) {
        $sid -in ('S-1-5-32-544', 'S-1-5-18', 'S-1-3-0', 'S-1-3-1') -or $sid -like 'S-1-5-80-*'
      }
      foreach ($path in ([Console]::In.ReadToEnd() | ConvertFrom-Json)) {
        $acl = Get-Acl -LiteralPath $path
        $sidType = [System.Security.Principal.SecurityIdentifier]
        if (-not (AdminSid ($acl.GetOwner($sidType).Value))) { exit 1 }
        foreach ($rule in $acl.GetAccessRules($true,$true,$sidType)) {
          if ($rule.AccessControlType -eq 'Allow' -and
              $rule.FileSystemRights -match 'Write|Modify|FullControl|CreateFiles|AppendData|CreateDirectories|Delete|TakeOwnership|ChangePermissions' -and
              -not (AdminSid ($rule.IdentityReference.Value))) { exit 1 }
        }
      }`
    const root = process.env.SystemRoot || "C:\\Windows"
    const powershell = join(
      /^[A-Za-z]:\\Windows$/i.test(root) ? root : "C:\\Windows",
      "System32",
      "WindowsPowerShell",
      "v1.0",
      "powershell.exe",
    )
    try {
      execFileSync(
        powershell,
        ["-NoProfile", "-NonInteractive", "-Command", script],
        {
          input: JSON.stringify([...paths]),
          stdio: ["pipe", "ignore", "ignore"],
          timeout: 5000,
          windowsHide: true,
        },
      )
    } catch {
      return
    }
  } else {
    for (const path of paths) {
      const stat = statSync(path)
      if (
        lstatSync(path).uid !== 0 ||
        stat.uid !== 0 ||
        (stat.mode & 0o022) !== 0
      )
        return
    }
  }
  return folderTrustSetting(file)
}

export const geminiWorkspaceTrust = (workspace: string): WorkspaceTrust => {
  const env = process.env
  if (
    env.GEMINI_RESTRICTED_MODE === "true" ||
    env.GEMINI_CLI_TRUST_WORKSPACE === "false"
  ) {
    const setting =
      env.GEMINI_RESTRICTED_MODE === "true"
        ? "GEMINI_RESTRICTED_MODE=true"
        : "GEMINI_CLI_TRUST_WORKSPACE=false"
    throw new Error(
      `Gemini CLI cannot load the QuestDB tools in ${workspace} while ${setting}. Check your Gemini CLI environment, then run connect again.`,
    )
  }
  if (env.GEMINI_CLI_TRUST_WORKSPACE === "true") return "trusted"

  const home = resolve(workspace, env.GEMINI_CLI_HOME || homedir())
  const gemini = join(home, ".gemini")
  const system = resolve(
    workspace,
    env.GEMINI_CLI_SYSTEM_SETTINGS_PATH || systemSettingsPath(),
  )
  const defaults =
    env.GEMINI_CLI_SYSTEM_DEFAULTS_PATH ||
    join(dirname(system), "system-defaults.json")
  const policy = managedSetting(system)
  const enabled =
    policy ??
    folderTrustSetting(join(gemini, "settings.json")) ??
    managedSetting(resolve(workspace, defaults)) ??
    true

  // Only a workspace Gemini initially trusts can supply its own settings.
  if (
    !enabled &&
    !(
      policy === undefined &&
      folderTrustSetting(join(workspace, ".gemini", "settings.json")) === true
    )
  )
    return "trusted"

  return folderRule(workspace, trustedFoldersPath(workspace))
}

const trustedFoldersPath = (workspace: string): string => {
  const home = process.env.GEMINI_CLI_HOME || homedir()
  const runtime =
    process.env.SANDBOX === "sandbox-exec"
      ? join(home, ".cache", ".gemini")
      : join(home, ".gemini")
  return resolve(
    workspace,
    process.env.GEMINI_CLI_TRUSTED_FOLDERS_PATH ||
      join(runtime, "trustedFolders.json"),
  )
}

const MAX_SYMLINK_DEPTH = 40

const resolveWriteTarget = (file: string): string => {
  try {
    return realpathSync(file)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err
  }
  let current = resolve(file)
  for (let depth = 0; ; depth++) {
    let stat: Stats
    try {
      stat = lstatSync(current)
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") break
      throw err
    }
    if (!stat.isSymbolicLink()) break
    if (depth >= MAX_SYMLINK_DEPTH)
      throw Object.assign(
        new Error(`ELOOP: too many levels of symbolic links, open '${file}'`),
        { code: "ELOOP" },
      )
    const linkTarget = readlinkSync(current)
    if (
      linkTarget.endsWith("/") ||
      (process.platform === "win32" && linkTarget.endsWith("\\"))
    )
      throw Object.assign(
        new Error(
          `ENOENT: symbolic link target is a directory path: ${linkTarget}`,
        ),
        { code: "ENOENT" },
      )
    current = resolve(realpathSync(dirname(current)), linkTarget)
    try {
      return realpathSync(current)
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err
    }
  }
  return join(realpathSync(dirname(current)), basename(current))
}

export const saveWorkspaceTrust = async (
  workspace: string,
  previous: WorkspaceTrust,
): Promise<void> => {
  const file = trustedFoldersPath(workspace)
  try {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
    // Use Gemini's lock directory even on the first write. Follow a custom
    // trust-file symlink chain (including dangling links) without replacing
    // the symlink itself.
    const target = resolveWriteTarget(file)
    const release = await lockfile.lock(target, {
      realpath: false,
      retries: { retries: 8, minTimeout: 50, maxTimeout: 300 },
    })
    try {
      const source = readJsonText(target)
      const entries = jsonObject(file, source)
      const current = folderRule(workspace, file, entries)
      if (current === "trusted") return
      if (current !== previous)
        throw new Error("The folder trust rule changed. Run connect again.")
      const realWorkspace = realPath(workspace)
      const folder = normalized(realWorkspace)
      const key =
        Object.keys(entries)
          .reverse()
          .find(
            (entryKey) =>
              entries[entryKey] === "DO_NOT_TRUST" &&
              canonical(resolve(workspace, entryKey)) === folder,
          ) ?? realWorkspace
      const edited = applyEdits(
        source,
        modify(source, [key], "TRUST_FOLDER", {
          formattingOptions: { insertSpaces: true, tabSize: 2 },
        }),
      )
      if (folderRule(workspace, file, jsonObject(file, edited)) !== "trusted")
        throw new Error(
          "Another Gemini trust rule applies to this folder. Review it in Gemini CLI.",
        )
      const temp = `${target}.tmp.${randomUUID()}`
      try {
        writeFileSync(temp, edited, { flag: "wx", mode: 0o600 })
        renameSync(temp, target)
      } finally {
        rmSync(temp, { force: true })
      }
    } finally {
      await release()
    }
  } catch (err) {
    throw new Error(
      `Could not save Gemini CLI folder trust to ${file}. ${err instanceof Error ? err.message : String(err)}`,
      { cause: err },
    )
  }
}

// Resolves false when the user cancels the connection at the question,
// by choosing to or with Ctrl+C.
export const confirmGeminiWorkspaceTrust = async (
  workspace: string,
  agentEnv: Record<string, string>,
): Promise<boolean> => {
  const trust = geminiWorkspaceTrust(workspace)
  if (trust === "trusted") return true
  if (!process.stdin.isTTY || !process.stdout.isTTY)
    throw new Error(
      `Gemini CLI does not trust ${workspace}. In Gemini CLI, run /permissions trust ${workspace}, choose Trust folder, then run connect again.`,
    )

  const { select } = await import("@inquirer/prompts")
  const folder = JSON.stringify(workspace)
  const message =
    trust === "denied"
      ? `A saved “Do not trust” rule applies to ${folder}. How should Gemini use this folder?`
      : `Trust ${folder} for Gemini?`
  const choice = await select<"cancel" | "once" | "always">({
    message,
    default: "cancel",
    choices: [
      { name: "Cancel connection", value: "cancel" },
      { name: "Trust for this connection", value: "once" },
      { name: "Always trust this folder in Gemini", value: "always" },
    ],
  }).catch((err: unknown): "cancel" => {
    // Ctrl+C at the question.
    if (err instanceof Error && err.name === "ExitPromptError") return "cancel"
    throw err
  })
  if (choice === "cancel") return false
  if (choice === "always") await saveWorkspaceTrust(workspace, trust)
  else agentEnv.GEMINI_CLI_TRUST_WORKSPACE = "true"
  return true
}
