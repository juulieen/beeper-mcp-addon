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
import { createHash, randomBytes } from "node:crypto";
import { chmod, lstat, mkdir, readdir, readFile, rename, rm, rmdir, writeFile } from "node:fs/promises";
import { homedir, platform, userInfo } from "node:os";
import { dirname, join, resolve } from "node:path";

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

/**
 * One secret kept in the store: its keyring account, its fallback file and its DPAPI file (Windows).
 * `kind` tags an entry in the keyring so all entries of that kind can be found and deleted together;
 * `privateDir` makes the fallback folder refuse to be shared (owned by someone else, or open to others).
 */
export type SecretEntry = { account: string; label: string; file: string; dpapiFile: string; kind?: string; privateDir?: boolean };
export const WEBHOOK_KIND = "webhook-signing";
export const TOKEN_ENTRY: SecretEntry = { account: ACCOUNT, label: "Beeper token (beeper-mcp-addon)", file: TOKEN_FILE, dpapiFile: DPAPI_FILE };
/** Fallback folder of the webhook signing secrets: next to the token file when BEEPER_TOKEN_FILE is set. */
export const WEBHOOK_SECRETS_DIR = join(process.env.BEEPER_TOKEN_FILE ? dirname(resolve(process.env.BEEPER_TOKEN_FILE)) : CONFIG_DIR, "webhook-secrets");
const WEBHOOK_DPAPI_DIR = join(CONFIG_DIR, "webhook-secrets");

/**
 * The signing secret of one `notify` webhook URL: one entry per URL, so saving or deleting one never
 * reads or rewrites the others. Named by a hash of the URL (the URL itself may hold a token).
 */
export function webhookSecretEntry(url: string): SecretEntry {
  const id = createHash("sha256").update(url).digest("hex").slice(0, 32);
  let site = "a webhook";
  try {
    site = new URL(url).origin;
  } catch {}
  return {
    account: `webhook:${id}`,
    label: `Webhook signing secret for ${site} (beeper-mcp-addon)`,
    file: join(WEBHOOK_SECRETS_DIR, `${id}.secret`),
    dpapiFile: join(WEBHOOK_DPAPI_DIR, `${id}.dpapi`),
    kind: WEBHOOK_KIND,
    privateDir: true,
  };
}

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
let linuxKeyringCheckedAt = 0;
async function hasSecretService(): Promise<boolean> {
  // A keyring found is kept; one not found is looked for again after a minute (the notifier may start before the keyring daemon).
  if (linuxKeyring === undefined || (!linuxKeyring && Date.now() - linuxKeyringCheckedAt > 60_000)) {
    // `secret-tool` exists and a keyring daemon answers on the session bus ("Could not connect" over SSH without a bus).
    const probe = await run("secret-tool", ["search", "service", SERVICE]);
    linuxKeyring = probe.code === 0 || (probe.code === 1 && !/not found|cannot|could not|not provided|error/i.test(probe.stderr));
    linuxKeyringCheckedAt = Date.now();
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

/** `security -w` prints the secret as hex when it contains non-ASCII bytes. The token is JSON ("{…"); webhook secrets are printable ASCII, never hex-printed, so they are read as is. */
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
    const kind = e.kind ? ` -D "${e.kind}"` : "";
    const r = await run("security", ["-i"], `add-generic-password -U -s "${SERVICE}" -a "${e.account}"${kind} -w "${escaped}"\n`);
    if (r.code === 0 && !/error/i.test(r.stderr)) return b;
    lastError = r.stderr.trim() || `security exited with ${r.code}`;
  } else if (b === "windows-dpapi") {
    await mkdir(dirname(e.dpapiFile), { recursive: true });
    const r = await powershell(
      `$s = [Console]::In.ReadToEnd() | ConvertTo-SecureString -AsPlainText -Force; ` +
        `ConvertFrom-SecureString $s | Set-Content -NoNewline -Path ${psQuote(e.dpapiFile)}`,
      value,
    );
    if (r.code === 0) return b;
    lastError = r.stderr.trim() || `powershell exited with ${r.code}`;
  } else if (b === "secret-service") {
    const r = await run("secret-tool", ["store", `--label=${e.label}`, "service", SERVICE, "account", e.account, ...(e.kind ? ["kind", e.kind] : [])], value);
    if (r.code === 0) return b;
    lastError = r.stderr.trim() || `secret-tool exited with ${r.code}`;
  }
  // Fallback: owner-only file.
  // Through a new temporary file (random name, never an existing file or link): a crash mid-write
  // never leaves a half-written secret.
  await mkdir(dirname(e.file), { recursive: true, mode: 0o700 });
  if (e.privateDir) await checkPrivateDir(dirname(e.file));
  const tmp = `${e.file}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    await writeFile(tmp, value, { mode: 0o600, flag: "wx" });
    await chmod(tmp, 0o600).catch(() => {});
    await rename(tmp, e.file);
  } catch (err) {
    await rm(tmp, { force: true });
    throw err;
  }
  return "file";
}

/** A folder for secret files must be ours and closed to others (POSIX; Windows folders inherit the profile's ACL). */
async function checkPrivateDir(dir: string): Promise<void> {
  if (platform() === "win32") return;
  const st = await lstat(dir);
  if (!st.isDirectory() || st.isSymbolicLink() || st.uid !== process.getuid?.() || st.mode & 0o077)
    throw new SecretStoreError(`${dir} must be a folder owned by you and closed to others (chmod 700): not writing a secret there.`);
}

/** The OS store couldn't be read (locked, no keyring daemon…): unlike "nothing stored", callers must not act as if empty. */
export class SecretStoreError extends Error {}

/**
 * A keyring value and a fallback file for the same entry means it was set from a session without the
 * keyring (SSH, say) while the keyring held another value: which one is current can't be told, so neither is used.
 */
async function onlyCopy(e: SecretEntry, value: string): Promise<string> {
  const file = await lstat(e.file).then(() => true, () => false);
  if (file) throw new SecretStoreError(`it is both in the system store and in ${e.file} (set from a session without the keyring?): set it again from the session where the notifier runs`);
  return value;
}

/**
 * Strict read for the webhook secrets: `undefined` only when nothing is stored, an error when the
 * store can't be read. No migration: a read never writes (the notifier reads without a lock).
 */
export async function lookupSecret(e: SecretEntry): Promise<string | undefined> {
  const b = await backend();
  const fail = (what: string, r: { code: number; stderr: string }) =>
    new SecretStoreError(`${what} failed (exit ${r.code}${r.stderr.trim() ? `: ${r.stderr.trim().slice(0, 200)}` : ""})`);
  if (b === "macos-keychain") {
    const r = await run("security", ["find-generic-password", "-s", SERVICE, "-a", e.account, "-w"]);
    if (r.code === 0 && r.stdout.trim()) return onlyCopy(e, r.stdout.trim());
    if (r.code !== 44) throw fail("Reading the macOS Keychain", r); // 44: no such item
  } else if (b === "windows-dpapi") {
    const r = await powershell(
      `if (Test-Path ${psQuote(e.dpapiFile)}) { $s = Get-Content -Raw ${psQuote(e.dpapiFile)} | ConvertTo-SecureString; ` +
        `[Runtime.InteropServices.Marshal]::PtrToStringBSTR([Runtime.InteropServices.Marshal]::SecureStringToBSTR($s)) }`,
    );
    if (r.code !== 0) throw fail("Decrypting with DPAPI", r);
    if (r.stdout.trim()) return onlyCopy(e, r.stdout.trim());
  } else if (b === "secret-service") {
    const r = await run("secret-tool", ["lookup", "service", SERVICE, "account", e.account]);
    if (r.code === 0 && r.stdout.trim()) return onlyCopy(e, r.stdout.trim());
    // Nothing stored: exit 1 (or 0) with nothing on stderr. Anything else is the keyring failing.
    if ((r.code !== 0 && r.code !== 1) || r.stderr.trim()) throw fail("Reading the system keyring", r);
  }
  try {
    return (await readFile(e.file, "utf8")).trim() || undefined;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw new SecretStoreError(`Reading ${e.file} failed (${(err as NodeJS.ErrnoException).code ?? "error"})`);
  }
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

/** `secret-tool clear` exits 1 with nothing on stderr when nothing matched: that is "nothing to delete", not a refusal. */
const clearFailed = (r: { code: number; stderr: string }) => (r.code !== 0 && r.code !== 1) || r.stderr.trim() !== "";

/** Like deleteSecret, but a store that refuses is an error (for webhook secrets: "removed" must be true). Files are removed either way. */
export async function deleteSecretStrict(e: SecretEntry): Promise<void> {
  const b = await backend();
  try {
    let r: { code: number; stderr: string } | undefined;
    if (b === "macos-keychain") {
      r = await run("security", ["delete-generic-password", "-s", SERVICE, "-a", e.account]);
      if (r.code === 44) r = undefined; // nothing stored
    } else if (b === "secret-service") {
      r = await run("secret-tool", ["clear", "service", SERVICE, "account", e.account]);
      if (!clearFailed(r)) r = undefined;
    }
    if (r && r.code !== 0) throw new SecretStoreError(`the system store refused to delete it (exit ${r.code}${r.stderr.trim() ? `: ${r.stderr.trim().slice(0, 200)}` : ""})`);
  } finally {
    await rm(e.dpapiFile, { force: true });
    await rm(e.file, { force: true });
  }
}

/** Deletes every webhook signing secret, listed or not (left over by a failed save, say). Never the token. */
export async function deleteAllWebhookSecrets(): Promise<void> {
  const b = await backend();
  try {
    if (b === "macos-keychain") {
      // Find one item of this kind, check its account is a webhook one, delete exactly that account; repeat.
      // Checking the account means the token is never deleted, even if a `security` version ignored -D.
      for (let i = 0; i < 1000; i++) {
        const found = await run("security", ["find-generic-password", "-s", SERVICE, "-D", WEBHOOK_KIND]);
        if (found.code === 44) break; // none left
        if (found.code !== 0) throw new SecretStoreError(`the macOS Keychain could not be searched (exit ${found.code})`);
        const account = found.stdout.match(/"acct"<blob>="(webhook:[0-9a-f]{32})"/)?.[1];
        if (!account) throw new SecretStoreError("the macOS Keychain returned an item that is not a webhook secret: nothing more was deleted");
        const r = await run("security", ["delete-generic-password", "-s", SERVICE, "-a", account]);
        if (r.code !== 0) throw new SecretStoreError(`the macOS Keychain refused to delete (exit ${r.code})`);
      }
    } else if (b === "secret-service") {
      // Matches only items carrying kind=webhook-signing: the token has no such attribute.
      const r = await run("secret-tool", ["clear", "service", SERVICE, "kind", WEBHOOK_KIND]);
      if (clearFailed(r)) throw new SecretStoreError(`the system keyring refused to delete (exit ${r.code})`);
    }
  } finally {
    // Only our own files (a folder of that name next to BEEPER_TOKEN_FILE could hold someone else's), then the folder if empty.
    for (const [dir, ext] of [[WEBHOOK_DPAPI_DIR, ".dpapi"], [WEBHOOK_SECRETS_DIR, ".secret"]] as const) {
      const names = await readdir(dir).catch(() => [] as string[]);
      for (const name of names) if (/^[0-9a-f]{32}/.test(name) && (name.endsWith(ext) || name.endsWith(".tmp"))) await rm(join(dir, name), { force: true });
      await rmdir(dir).catch(() => {});
    }
  }
}

export function describe(b: Backend, e: SecretEntry = TOKEN_ENTRY): string {
  return {
    "macos-keychain": `macOS Keychain (service "${SERVICE}")`,
    "windows-dpapi": `${e.dpapiFile}, encrypted for Windows user ${userInfo().username}`,
    "secret-service": `system keyring (service "${SERVICE}")`,
    file: `${e.file} (readable only by you)`,
  }[b];
}
