import assert from "node:assert/strict";
import path from "node:path";
import { describe, it } from "node:test";
import type { ExecFn } from "../../src/mcp/device";
import {
  normalizeSha256,
  parseApksigner,
  parseKeytool,
  parseSigningReport,
  readFingerprints,
} from "../../src/cli/domain/links/fingerprint";
import { readProject } from "../../src/cli/domain/links/project";
import { MANIFEST, fixtureDir } from "./helpers";

/** The React Native template's `android/app/debug.keystore`, which every new project ships. */
const TEMPLATE_DEBUG = "FA:C6:17:45:DC:09:03:78:6F:B9:ED:E6:2A:96:2B:39:9F:73:48:F0:BB:6F:89:9B:83:32:66:75:91:03:3B:9C";
const RELEASE = "11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF:00";

const KEYTOOL_OUTPUT = `Keystore type: PKCS12

Your keystore contains 1 entry

Alias name: androiddebugkey
Certificate fingerprints:
	 SHA1: 5E:8F:16:06:2E:A3:CD:2C:4A:0D:54:78:76:BA:A6:F3:8C:AB:F6:25
	 SHA256: ${TEMPLATE_DEBUG}
`;

const SIGNING_REPORT = `
> Task :app:signingReport
Variant: debug
Config: debug
Store: /work/app/android/app/debug.keystore
Alias: androiddebugkey
MD5: 20:F4:61:48:B7:2D:8E:5E:5C:A2:3D:37:A4:F4:14:90
SHA1: 5E:8F:16:06:2E:A3:CD:2C:4A:0D:54:78:76:BA:A6:F3:8C:AB:F6:25
SHA-256: ${TEMPLATE_DEBUG}
Valid until: Wednesday, May 1, 2052
----------
Variant: release
Config: release
Store: /work/app/android/app/release.keystore
Alias: upload
SHA-256: ${RELEASE}
----------
Variant: debugAndroidTest
Config: none
----------
`;

/** An exec that answers by the program's base name, recording every call. */
function fakeExec(answers: Record<string, string | Error>): ExecFn & { calls: string[][] } {
  const calls: string[][] = [];
  const exec = (async (file: string, args: string[]) => {
    calls.push([file, ...args]);
    const answer = answers[path.basename(file)];
    if (answer instanceof Error) throw answer;
    if (answer === undefined) throw Object.assign(new Error(`spawn ${file} ENOENT`), { code: "ENOENT" });
    return { stdout: answer, stderr: "" };
  }) as ExecFn & { calls: string[][] };
  exec.calls = calls;
  return exec;
}

describe("links fingerprint", () => {
  it("normalizes every tool's output to uppercase colon-separated SHA-256", () => {
    assert.equal(normalizeSha256(TEMPLATE_DEBUG.toLowerCase().replaceAll(":", "")), TEMPLATE_DEBUG);
    assert.equal(normalizeSha256("5E:8F:16:06"), null);
  });

  it("reads keytool output with its alias", () => {
    assert.deepEqual(parseKeytool(KEYTOOL_OUTPUT), [{ alias: "androiddebugkey", sha256: TEMPLATE_DEBUG }]);
  });

  it("reads one entry per signing variant and skips Config: none", () => {
    const entries = parseSigningReport(SIGNING_REPORT);
    assert.deepEqual(
      entries.map((e) => [e.module, e.variant, e.sha256]),
      [
        ["app", "debug", TEMPLATE_DEBUG],
        ["app", "release", RELEASE],
      ]
    );
  });

  it("reads apksigner's lowercase digest", () => {
    const hex = TEMPLATE_DEBUG.replaceAll(":", "").toLowerCase();
    assert.deepEqual(parseApksigner(`Signer #1 certificate DN: CN=Android Debug\nSigner #1 certificate SHA-256 digest: ${hex}\n`), [TEMPLATE_DEBUG]);
  });

  it("merges a key found in the keystore and in signingReport into one entry", async () => {
    const dir = fixtureDir({
      "package.json": JSON.stringify({ dependencies: { "react-native": "0.81.0" } }),
      "android/app/src/main/AndroidManifest.xml": MANIFEST,
      "android/app/build.gradle": 'applicationId "com.acme.app"',
      "android/app/debug.keystore": "binary",
      "android/gradlew": "",
    });
    const project = await readProject(dir);
    const exec = fakeExec({ keytool: KEYTOOL_OUTPUT, gradlew: SIGNING_REPORT });
    const report = await readFingerprints({ project, exec, gradle: true, home: fixtureDir({}) });
    assert.equal(report.fingerprints.length, 2);
    const debug = report.fingerprints.find((f) => f.sha256 === TEMPLATE_DEBUG);
    assert.deepEqual(debug?.sources.map((s) => s.kind), ["project-debug-keystore", "gradle-signing-report"]);
    assert.equal(debug?.dashboardField, "debug_certificates");
    assert.equal(report.fingerprints.find((f) => f.sha256 === RELEASE)?.dashboardField, "production_certificate");
    assert.deepEqual(report.remote.map((r) => r.kind), ["play-app-signing"]);
  });

  it("reports a missing JDK once and keeps going", async () => {
    const dir = fixtureDir({
      "settings.gradle": "",
      "app/src/main/AndroidManifest.xml": MANIFEST,
      "app/debug.keystore": "binary",
    });
    const home = fixtureDir({ ".android/debug.keystore": "binary" });
    const project = await readProject(dir);
    const exec = fakeExec({ keytool: new Error("The operation couldn’t be completed. Unable to locate a Java Runtime.") });
    const report = await readFingerprints({ project, exec, home });
    assert.deepEqual(report.checks.map((c) => c.id), ["jdk-missing"]);
    assert.equal(exec.calls.length, 1);
  });

  it("says when an Expo app has no android/ directory yet", async () => {
    const dir = fixtureDir({
      "package.json": JSON.stringify({ dependencies: { expo: "54.0.0" } }),
      "app.json": JSON.stringify({ expo: { android: { package: "com.acme.app" } } }),
    });
    const report = await readFingerprints({ project: await readProject(dir), exec: fakeExec({}), home: fixtureDir({}) });
    assert.deepEqual(report.checks.map((c) => c.id), ["project-debug-keystore-missing"]);
    assert.deepEqual(report.remote.map((r) => r.kind), ["eas", "play-app-signing"]);
  });
});
