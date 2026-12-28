// Which system's commands a folder takes. Pure, so node --test covers it.

/**
 * "remote" for a folder on another machine, else the platform (window().platform), except
 * that Windows running your terminals in WSL (settings().wsl, the distribution's name) takes
 * Linux commands and Linux paths.
 */
export function systemOf(platform, on, wsl) {
  if (on) return "remote";
  return platform === "windows" && wsl ? "linux" : platform;
}
