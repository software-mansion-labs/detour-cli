import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/** Loaded before every test file, so no test reads or writes the real `~/.config/detour-experiments`. */
const home = fs.mkdtempSync(path.join(os.tmpdir(), "detour-cli-home-"));
process.env["HOME"] = home;
process.env["USERPROFILE"] = home;
process.env["XDG_CONFIG_HOME"] = path.join(home, ".config");
delete process.env["DETOUR_CLI_KEY"];
delete process.env["EXPO_PUBLIC_DETOUR_APP_ID"];
delete process.env["EXPO_PUBLIC_DETOUR_DASHBOARD_URL"];
