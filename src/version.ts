import fs from "node:fs";
import path from "node:path";

/** Read from the package manifest, which sits one level above both `src` and `dist`. */
export const CLI_VERSION: string = (
  JSON.parse(fs.readFileSync(path.join(__dirname, "..", "package.json"), "utf8")) as { version: string }
).version;
