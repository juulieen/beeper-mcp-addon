// The real OS secret store of the machine running the tests (Keychain, DPAPI, keyring or file),
// under a test-only service name so the user's token is never touched.
import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { platform } from "node:os";
import { statSync } from "node:fs";
import { tempDir } from "./helpers.mjs";

const dir = tempDir("secret");
process.env.BEEPER_ADDON_TEST_SERVICE = `beeper-mcp-addon-test-${process.pid}`;
process.env.APPDATA = dir; // DPAPI file location on Windows
process.env.XDG_CONFIG_HOME = dir; // fallback file location elsewhere
delete process.env.BEEPER_TOKEN_FILE;
const store = await import("../dist/secret-store.js");

test("save, read back and delete a secret in the OS store", async () => {
  const value = JSON.stringify({ access_token: 'tok-"quoted"\\-\u00e9', created_at: new Date().toISOString() });
  const where = await store.saveSecret(value);
  const expected = { darwin: "macos-keychain", win32: "windows-dpapi" }[platform()];
  if (expected && where !== expected) console.log(`# secret store fell back to "${where}" (expected ${expected}): ${store.lastBackendError()}`);
  if (process.env.CI && expected) assert.equal(where, expected, `the ${expected} backend failed on CI: ${store.lastBackendError()}`);
  assert.equal(await store.readSecret(), value);
  await store.deleteSecret();
  assert.equal(await store.readSecret(), undefined);
});

test("the fallback file is readable only by the user", { skip: platform() === "win32" }, async () => {
  process.env.BEEPER_TOKEN_FILE = join(dir, "forced", "token.json");
  const forced = await import(`../dist/secret-store.js?forced`);
  assert.equal(await forced.saveSecret("x"), "file");
  assert.equal(statSync(process.env.BEEPER_TOKEN_FILE).mode & 0o777, 0o600);
  await forced.deleteSecret();
});

test("webhook secrets: one entry per URL; a store that can't be read is an error, not empty", { skip: platform() === "win32" }, async () => {
  process.env.BEEPER_TOKEN_FILE = join(dir, "strict", "token.json");
  const forced = await import(`../dist/secret-store.js?strict`);
  const a = forced.webhookSecretEntry("https://a.example/hook?token=SECRET");
  const b = forced.webhookSecretEntry("https://b.example/hook");
  assert.notEqual(a.account, b.account);
  assert.ok(!JSON.stringify(a).includes("SECRET")); // named by a hash: the URL's own token isn't in the entry
  assert.equal(await forced.lookupSecret(a), undefined);
  await forced.saveSecret("secret-a-1234567890", a);
  await forced.saveSecret("secret-b-1234567890", b);
  assert.equal(await forced.lookupSecret(a), "secret-a-1234567890");
  assert.equal(statSync(a.file).mode & 0o777, 0o600);
  await forced.deleteSecret(a);
  assert.equal(await forced.lookupSecret(a), undefined);
  assert.equal(await forced.lookupSecret(b), "secret-b-1234567890");
  // Unreadable (here a folder where the file should be): SecretStoreError, never "nothing stored".
  const { mkdirSync } = await import("node:fs");
  mkdirSync(a.file, { recursive: true });
  await assert.rejects(forced.lookupSecret(a), forced.SecretStoreError);
  // The fallback folder must be private: a folder open to others is refused.
  const { chmodSync, rmSync } = await import("node:fs");
  rmSync(a.file, { recursive: true, force: true });
  chmodSync(forced.WEBHOOK_SECRETS_DIR, 0o777);
  await assert.rejects(forced.saveSecret("secret-c-1234567890", a), /closed to others/);
  chmodSync(forced.WEBHOOK_SECRETS_DIR, 0o700);
  // Deleting them all removes only the addon's own files: anything else in a folder of that name stays.
  const { writeFileSync, existsSync } = await import("node:fs");
  await forced.saveSecret("secret-d-1234567890", a);
  writeFileSync(join(forced.WEBHOOK_SECRETS_DIR, "notes.txt"), "not ours");
  await forced.deleteAllWebhookSecrets();
  assert.equal(await forced.lookupSecret(a), undefined);
  assert.equal(await forced.lookupSecret(b), undefined);
  assert.ok(existsSync(join(forced.WEBHOOK_SECRETS_DIR, "notes.txt")));
  delete process.env.BEEPER_TOKEN_FILE;
});
