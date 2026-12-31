// Changes files in the checkout for as long as a run needs them.
import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname } from "node:path";

/** Runs `action` while each file holds the given content, then puts every file back as it was. */
export function withFiles(contents, action) {
  const originals = [...contents.keys()].map((file) => [
    file,
    existsSync(file) ? readFileSync(file) : undefined,
  ]);
  try {
    for (const [file, content] of contents) {
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, content);
    }
    return action();
  } finally {
    for (const [file, content] of originals)
      if (content === undefined) rmSync(file, { force: true });
      else writeFileSync(file, content);
  }
}
