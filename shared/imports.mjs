// Follows the imports between a project's files.
import { existsSync, readFileSync, statSync } from "node:fs";
import { matchesGlob, posix } from "node:path";
import { git } from "./changes.mjs";

const EXTENSIONS = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx"];
const isFile = (path) => existsSync(path) && statSync(path).isFile();

/**
 * The project files a test imports by a relative path, or through SvelteKit's $lib or #lib. A .js import also finds the
 * .ts file it stands for.
 */
export function importedFiles(test, source) {
  const found = new Set();
  for (const [, name] of source.matchAll(
    /(?:\bfrom|\bimport|\bimport\s*\()\s*["']((?:\.{1,2}|[$#]lib)\/[^"'?]+)["']/gu,
  )) {
    const path = name.startsWith(".")
      ? posix.join(posix.dirname(test), name)
      : posix.join("src", name.slice(1));
    const stem = path.replace(/\.[cm]?jsx?$/u, "");
    const file = [
      path,
      ...EXTENSIONS.map((extension) => stem + extension),
      ...EXTENSIONS.map((extension) => `${path}/index${extension}`),
    ].find(isFile);
    if (file && /\.[cm]?[jt]sx?$/u.test(file) && !file.startsWith("../"))
      found.add(file);
  }
  return [...found];
}

/**
 * The tests closest to each file: the ones that import it or, when none does, the ones that import it through the fewest
 * other files. Changed tests that reach a file in any number of steps are included.
 * @param tests glob of the test files
 */
export function closestTests(files, tests, changedTests) {
  const importers = new Map();
  for (const file of git("ls-files", "-z").split("\0")) {
    if (!EXTENSIONS.some((extension) => file.endsWith(extension))) continue;
    for (const imported of importedFiles(file, readFileSync(file, "utf8")))
      importers.set(imported, [...(importers.get(imported) ?? []), file]);
  }
  const chosen = new Set();
  for (const file of files) {
    const seen = new Set([file]);
    let found = false;
    for (let step = [file]; step.length > 0;) {
      const next = new Set(step.flatMap((path) => importers.get(path) ?? []));
      step = [...next].filter((path) => !seen.has(path));
      for (const path of step) seen.add(path);
      const reached = step.filter((path) => matchesGlob(path, tests));
      for (const test of reached)
        if (!found || changedTests.has(test)) chosen.add(test);
      found ||= reached.length > 0;
    }
  }
  return [...chosen].sort();
}
