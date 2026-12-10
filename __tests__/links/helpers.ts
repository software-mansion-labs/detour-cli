import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/** Writes `files` (relative path to contents) into a fresh temporary directory. */
export function fixtureDir(files: Record<string, string>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "detour-links-"));
  for (const [file, contents] of Object.entries(files)) {
    const full = path.join(dir, file);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, contents);
  }
  return dir;
}

export const MANIFEST = `<manifest xmlns:android="http://schemas.android.com/apk/res/android">
  <application>
    <activity android:name=".MainActivity">
      <!-- <intent-filter android:autoVerify="true"><data android:host="commented.example"/></intent-filter> -->
      <intent-filter android:autoVerify="true">
        <action android:name="android.intent.action.VIEW" />
        <category android:name="android.intent.category.DEFAULT" />
        <category android:name="android.intent.category.BROWSABLE" />
        <data android:scheme="https" android:host="acme.godetour.link" android:pathPrefix="/abc123" />
      </intent-filter>
      <intent-filter>
        <action android:name="android.intent.action.VIEW" />
        <category android:name="android.intent.category.DEFAULT" />
        <category android:name="android.intent.category.BROWSABLE" />
        <data android:scheme="myapp" />
      </intent-filter>
    </activity>
  </application>
</manifest>`;

export const ENTITLEMENTS = `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
  <key>com.apple.developer.associated-domains</key>
  <array>
    <string>applinks:acme.godetour.link</string>
    <string>webcredentials:acme.example</string>
  </array>
</dict></plist>`;

export const PBXPROJ = `
  PRODUCT_BUNDLE_IDENTIFIER = com.acme.app;
  PRODUCT_BUNDLE_IDENTIFIER = com.acme.app.widget;
  PRODUCT_BUNDLE_IDENTIFIER = "com.acme.appTests";
  PRODUCT_BUNDLE_IDENTIFIER = "$(PRODUCT_NAME:rfc1034identifier)";
  DEVELOPMENT_TEAM = ABCDE12345;
  CODE_SIGN_ENTITLEMENTS = Acme/Acme.entitlements;
`;
