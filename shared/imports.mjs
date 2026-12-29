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

/** For each project file, the files that import it. */
function importersOf() {
  const importers = new Map();
  for (const file of git("ls-files", "-z").split("\0")) {
    if (!EXTENSIONS.some((extension) => file.endsWith(extension))) continue;
    for (const imported of importedFiles(file, readFileSync(file, "utf8")))
      importers.set(imported, [...(importers.get(imported) ?? []), file]);
  }
  return importers;
}

/** The files that import a file directly, then those that import one of these, and so on, without repeats. */
function* steps(file, importers) {
  const seen = new Set([file]);
  let step = [file];
  while (step.length > 0) {
    const next = new Set(step.flatMap((path) => importers.get(path) ?? []));
    step = [...next].filter((path) => !seen.has(path));
    for (const path of step) seen.add(path);
    yield step;
  }
}

/** Folders and file names, without extensions, that two paths have in common from the start. */
function shared(one, other) {
  const parts = (path) => path.replace(/\.[^/]*$/u, "").split("/");
  const theirs = parts(other);
  const differs = parts(one).findIndex((part, at) => part !== theirs[at]);
  return differs === -1 ? Infinity : differs;
}

/**
 * For each file, the tests closest to it: the ones that import it or, when none does, the ones that import it through the
 * fewest other files. Of these, `most` are taken: changed ones first, then the file's own test, then those in the nearest
 * folders. Changed tests that reach a file in more steps are candidates too.
 * @param tests glob of the test files
 */
export function closestTests(files, tests, changedTests, most) {
  const importers = importersOf();
  const testsOf = (file) => {
    const reached = [...steps(file, importers)]
      .map((step) => step.filter((path) => matchesGlob(path, tests)))
      .filter((step) => step.length > 0);
    const changed = reached.flat().filter((test) => changedTests.has(test));
    return [...new Set([...changed, ...(reached[0] ?? [])])]
      .sort(
        (one, other) =>
          changedTests.has(other) - changedTests.has(one) ||
          Math.sign(shared(file, other) - shared(file, one)) ||
          one.localeCompare(other),
      )
      .slice(0, most);
  };
  return new Map(files.map((file) => [file, testsOf(file)]));
}
