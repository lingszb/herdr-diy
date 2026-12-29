import { appHome, window } from "herdr";
import { isWindows } from "./paths.js";

// window() can be null while a restored preview is loading, before the first frame.
let platform;
export function hostPlatform() {
  return platform ??= isWindows(appHome()) ? "windows" : window()?.platform;
}
