/**
 * Stores the Beeper token in the operating system's secret store, with no native dependency:
 *
 *   macOS    Keychain, via the built-in `security` tool
 *   Windows  a file encrypted with DPAPI (tied to the Windows user), via built-in PowerShell
 *   Linux    the Secret Service keyring (GNOME Keyring, KWallet) via `secret-tool`, when available
 *   fallback a JSON file readable only by the current user (mode 0600), like Claude Code on Linux
 *
 * The secret is always passed on stdin, never as a command-line argument, so it never shows up
 * in the process list.
 */
import { spawn } from "node:child_process";
import { chmod, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { homedir, platform, userInfo } from "node:os";
import { dirname, join } from "node:path";

// Tests use their own keychain entry (BEEPER_ADDON_TEST_SERVICE) so they never touch the real token.
const SERVICE = process.env.BEEPER_ADDON_TEST_SERVICE ?? "beeper-mcp-addon";
const ACCOUNT = "beeper-desktop-token";

export const CONFIG_DIR =
  platform() === "win32"
    ? join(process.env.APPDATA ?? join(homedir(), "AppData", "Roaming"), SERVICE)
    : join(process.env.XDG_CONFIG_HOME ?? join(homedir(), ".config"), SERVICE);

/** Plain-file location: used on Linux without a keyring, or when BEEPER_TOKEN_FILE is set. */
export const TOKEN_FILE = process.env.BEEPER_TOKEN_FILE ?? join(CONFIG_DIR, "token.json");
const DPAPI_FILE = join(CONFIG_DIR, "token.dpapi");

/** One secret kept in the store: its keyring account, its fallback file and its DPAPI file (Windows). */
export type SecretEntry = { account: string; label: string; file: string; dpapiFile: string };
export const TOKEN_ENTRY: SecretEntry = { account: ACCOUNT, label: "Beeper token (beeper-mcp-addon)", file: TOKEN_FILE, dpapiFile: DPAPI_FILE };
/** The webhook signing secrets of `notify`, all in one JSON value (URL → secret). */
export const WEBHOOK_SECRETS_ENTRY: SecretEntry = {
  account: "webhook-signing-secrets",
  label: "Webhook signing secrets (beeper-mcp-addon)",
  file: join(process.env.BEEPER_TOKEN_FILE ? dirname(process.env.BEEPER_TOKEN_FILE) : CONFIG_DIR, "webhook-secrets.json"),
  dpapiFile: join(CONFIG_DIR, "webhook-secrets.dpapi"),
};

export type Backend = "macos-keychain" | "windows-dpapi" | "secret-service" | "file";

function run(
  cmd: string,
  args: string[],
  input?: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(cmd, args, { stdio: ["pipe", "pipe", "pipe"], windowsHide: true, env });
    } catch {
      return resolve({ code: -1, stdout: "", stderr: `${cmd} not found` });
    }
    // A child that exits without reading stdin makes the write fail (EPIPE): that's its exit code's
    // business, not a crash of the server.
    child.stdin.on("error", () => {});
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("error", () => resolve({ code: -1, stdout, stderr: `${cmd} not found` }));
    child.on("close", (code) => resolve({ code: code ?? -1, stdout, stderr }));
    child.stdin.end(input ?? "");
  });
}

const psQuote = (s: string) => `'${s.replace(/'/g, "''")}'`;
// Started from PowerShell 7, PSModulePath points at modules Windows PowerShell 5.1 can't load
// ("ConvertTo-SecureString ... could not be loaded"): let powershell.exe use its own defaults.
const powershell = (script: string, input?: string) => {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => k.toUpperCase() !== "PSMODULEPATH"));
  return run("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], input, env);
};

let linuxKeyring: boolean | undefined;
async function hasSecretService(): Promise<boolean> {
  if (linuxKeyring === undefined) {
    // `secret-tool` exists and a keyring daemon answers on the session bus.
    const probe = await run("secret-tool", ["search", "service", SERVICE]);
    linuxKeyring = probe.code === 0 || (probe.code === 1 && !/not found|cannot|error/i.test(probe.stderr));
  }
  return linuxKeyring;
}

export async function backend(): Promise<Backend> {
  if (process.env.BEEPER_TOKEN_FILE) return "file";
  if (platform() === "darwin") return "macos-keychain";
  if (platform() === "win32") return "windows-dpapi";
  if (platform() === "linux" && (await hasSecretService())) return "secret-service";
  return "file";
}

let lastError: string | undefined;
/** Why the OS store was not used on the last save (shown by `login` when it falls back to a file). */
export const lastBackendError = () => lastError;

/** `security -w` prints the secret as hex when it contains non-ASCII bytes. Our secrets are JSON ("{…"). */
function fromKeychain(out: string): string {
  const v = out.trim();
  if (/^7b([0-9a-f]{2})+$/i.test(v)) return Buffer.from(v, "hex").toString("utf8");
  return v;
}

export async function saveSecret(value: string, e: SecretEntry = TOKEN_ENTRY): Promise<Backend> {
  const b = await backend();
  lastError = undefined;
  if (b === "macos-keychain") {
    // `security -i` reads commands from stdin: the token never appears in argv.
    const escaped = value.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
    const r = await run("security", ["-i"], `add-generic-password -U -s "${SERVICE}" -a "${e.account}" -w "${escaped}"\n`);
    if (r.code === 0 && !/error/i.test(r.stderr)) return b;
    lastError = r.stderr.trim() || `security exited with ${r.code}`;
  } else if (b === "windows-dpapi") {
    await mkdir(CONFIG_DIR, { recursive: true });
    const r = await powershell(
      `$s = [Console]::In.ReadToEnd() | ConvertTo-SecureString -AsPlainText -Force; ` +
        `ConvertFrom-SecureString $s | Set-Content -NoNewline -Path ${psQuote(e.dpapiFile)}`,
      value,
    );
    if (r.code === 0) return b;
    lastError = r.stderr.trim() || `powershell exited with ${r.code}`;
  } else if (b === "secret-service") {
    const r = await run("secret-tool", ["store", `--label=${e.label}`, "service", SERVICE, "account", e.account], value);
    if (r.code === 0) return b;
    lastError = r.stderr.trim() || `secret-tool exited with ${r.code}`;
  }
  // Fallback: owner-only file.
  await mkdir(dirname(e.file), { recursive: true, mode: 0o700 });
  await writeFile(e.file, value, { mode: 0o600 });
  await chmod(e.file, 0o600).catch(() => {});
  return "file";
}

export async function readSecret(e: SecretEntry = TOKEN_ENTRY): Promise<string | undefined> {
  const b = await backend();
  if (b === "macos-keychain") {
    const r = await run("security", ["find-generic-password", "-s", SERVICE, "-a", e.account, "-w"]);
    if (r.code === 0 && r.stdout.trim()) return fromKeychain(r.stdout);
  } else if (b === "windows-dpapi") {
    const r = await powershell(
      `if (Test-Path ${psQuote(e.dpapiFile)}) { $s = Get-Content -Raw ${psQuote(e.dpapiFile)} | ConvertTo-SecureString; ` +
        `[Runtime.InteropServices.Marshal]::PtrToStringBSTR([Runtime.InteropServices.Marshal]::SecureStringToBSTR($s)) }`,
    );
    if (r.code === 0 && r.stdout.trim()) return r.stdout.trim();
  } else if (b === "secret-service") {
    const r = await run("secret-tool", ["lookup", "service", SERVICE, "account", e.account]);
    if (r.code === 0 && r.stdout.trim()) return r.stdout.trim();
  }
  let fromFile: string | undefined;
  try {
    fromFile = (await readFile(e.file, "utf8")).trim() || undefined;
  } catch {
    return undefined;
  }
  // A keyring became available since the token was saved to a file: move it there.
  if (fromFile && b !== "file" && (await saveSecret(fromFile, e)) !== "file") await rm(e.file, { force: true });
  return fromFile;
}

export async function deleteSecret(e: SecretEntry = TOKEN_ENTRY): Promise<void> {
  const b = await backend();
  if (b === "macos-keychain") await run("security", ["delete-generic-password", "-s", SERVICE, "-a", e.account]);
  else if (b === "windows-dpapi") await rm(e.dpapiFile, { force: true });
  else if (b === "secret-service") await run("secret-tool", ["clear", "service", SERVICE, "account", e.account]);
  await rm(e.file, { force: true });
}

export function describe(b: Backend, e: SecretEntry = TOKEN_ENTRY): string {
  return {
    "macos-keychain": `macOS Keychain (service "${SERVICE}")`,
    "windows-dpapi": `${e.dpapiFile}, encrypted for Windows user ${userInfo().username}`,
    "secret-service": `system keyring (service "${SERVICE}")`,
    file: `${e.file} (readable only by you)`,
  }[b];
}
