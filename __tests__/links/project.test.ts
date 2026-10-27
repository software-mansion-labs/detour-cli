import assert from "node:assert/strict";
import path from "node:path";
import { describe, it } from "node:test";
import {
  androidHosts,
  detectKind,
  iosHosts,
  parseAssociatedDomain,
  parseEntitlementsDomains,
  parseGradle,
  parseManifestIntentFilters,
  pickBundleId,
  readProject,
} from "../../src/cli/domain/links/project";
import { ENTITLEMENTS, MANIFEST, PBXPROJ, fixtureDir } from "./helpers";


describe("links project reader", () => {
  it("parses associated domains from an entitlements plist", () => {
    assert.deepEqual(parseEntitlementsDomains(ENTITLEMENTS), ["applinks:acme.godetour.link", "webcredentials:acme.example"]);
  });

  it("picks the app target's bundle ID over extensions and tests", () => {
    assert.equal(pickBundleId(["com.acme.app.widget", "com.acme.app", "com.acme.appTests"]), "com.acme.app");
  });

  it("parses intent filters and skips commented-out ones", () => {
    const filters = parseManifestIntentFilters(MANIFEST);
    assert.equal(filters.length, 2);
    assert.equal(filters[0]?.autoVerify, true);
    assert.deepEqual(filters[0]?.data, [{ scheme: "https", host: "acme.godetour.link", pathPrefix: "/abc123" }]);
    assert.equal(filters[1]?.autoVerify, false);
  });

  it("reads applicationId and minSdk from Groovy and Kotlin Gradle files", () => {
    assert.deepEqual(parseGradle(`defaultConfig {\n applicationId "com.acme.app"\n minSdkVersion 24\n}`), { applicationId: "com.acme.app", minSdk: 24 });
    assert.deepEqual(parseGradle(`defaultConfig {\n applicationId = "com.acme.kt"\n minSdk = 26\n}`), { applicationId: "com.acme.kt", minSdk: 26 });
  });

  it("splits an applinks entry into host, port and mode", () => {
    assert.deepEqual(parseAssociatedDomain("applinks:Acme.godetour.link?mode=developer"), { service: "applinks", host: "acme.godetour.link", mode: "developer" });
    assert.deepEqual(parseAssociatedDomain("applinks:acme.example:8080"), { service: "applinks", host: "acme.example", port: "8080" });
  });

  it("reads an Expo app.json, with the Team ID from eas.json", async () => {
    const dir = fixtureDir({
      "package.json": JSON.stringify({ dependencies: { expo: "54.0.0", "react-native": "0.81.0", "@swmansion/react-native-detour": "2.3.2" } }),
      "app.json": JSON.stringify({
        expo: {
          ios: { bundleIdentifier: "com.acme.app", associatedDomains: ["applinks:acme.godetour.link"] },
          android: {
            package: "com.acme.app",
            intentFilters: [
              { action: "VIEW", autoVerify: true, data: [{ scheme: "https", host: "acme.godetour.link", pathPrefix: "/abc123" }], category: ["BROWSABLE", "DEFAULT"] },
            ],
          },
        },
      }),
      "eas.json": JSON.stringify({ submit: { production: { ios: { appleTeamId: "ABCDE12345" } } } }),
      ".env": "EXPO_PUBLIC_DETOUR_APP_ID=app\nEXPO_PUBLIC_DETOUR_API_KEY=key\n",
    });
    const project = await readProject(dir);
    assert.equal(project.kind, "expo");
    assert.equal(project.ios?.teamId, "ABCDE12345");
    assert.equal(project.ios?.sources.teamId, "eas.json");
    assert.deepEqual(iosHosts(project.ios!), ["acme.godetour.link"]);
    assert.deepEqual(androidHosts(project.android!), ["acme.godetour.link"]);
    assert.equal(project.android?.intentFilters[0]?.autoVerify, true);
    assert.equal(project.sdk, "@swmansion/react-native-detour");
    assert.deepEqual(project.detourEnv, { appId: true, apiKey: true, files: [".env"] });
  });

  it("reports a dynamic Expo config it could not evaluate", async () => {
    const dir = fixtureDir({
      "package.json": JSON.stringify({ dependencies: { expo: "54.0.0" } }),
      "app.json": JSON.stringify({ expo: { name: "x" } }),
      "app.config.ts": "export default ({ config }) => config;",
    });
    const project = await readProject(dir);
    assert.deepEqual(project.checks.map((c) => c.id), ["expo-config-dynamic"]);
  });

  it("reads a bare React Native project from its native files", async () => {
    const dir = fixtureDir({
      "package.json": JSON.stringify({ dependencies: { "react-native": "0.81.0" } }),
      "ios/Acme.xcodeproj/project.pbxproj": PBXPROJ,
      "ios/Acme/Acme.entitlements": ENTITLEMENTS,
      "android/app/src/main/AndroidManifest.xml": MANIFEST,
      "android/app/build.gradle": `android { defaultConfig { applicationId "com.acme.app"\n minSdkVersion rootProject.ext.minSdkVersion } }`,
      "android/build.gradle": `buildscript { ext { minSdkVersion = 24 } }`,
    });
    const project = await readProject(dir);
    assert.equal(project.kind, "react-native");
    assert.equal(project.ios?.bundleId, "com.acme.app");
    assert.equal(project.ios?.teamId, "ABCDE12345");
    assert.equal(project.ios?.sources.associatedDomains, path.join("ios", "Acme", "Acme.entitlements"));
    assert.equal(project.android?.packageName, "com.acme.app");
    assert.equal(project.android?.minSdk, 24);
  });

  it("detects Flutter, native iOS and native Android projects", () => {
    assert.equal(detectKind(fixtureDir({ "pubspec.yaml": "name: acme" })), "flutter");
    assert.equal(detectKind(fixtureDir({ "Acme.xcodeproj/project.pbxproj": PBXPROJ })), "ios");
    assert.equal(detectKind(fixtureDir({ "settings.gradle.kts": "" })), "android");
    assert.equal(detectKind(fixtureDir({ "README.md": "" })), "unknown");
  });
});
