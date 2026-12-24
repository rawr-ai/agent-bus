import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import { isAbsolute } from "node:path";

const invalid = () => new Error("Invalid private peer configuration.");
/** Private runtime files are explicit, bounded regular files of this OS user, never dotenv. */
export const readPrivateJson = (path: string, maximum = 32_768): unknown => {
  if (!isAbsolute(path)) throw invalid();
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (
      !stat.isFile() ||
      (stat.mode & 0o077) !== 0 ||
      stat.uid !== process.getuid?.() ||
      stat.size > maximum
    )
      throw invalid();
    const bytes = Buffer.alloc(maximum + 1);
    let length = 0;
    while (length <= maximum) {
      const size = readSync(fd, bytes, length, bytes.length - length, null);
      if (size === 0) break;
      length += size;
    }
    if (length > maximum) throw invalid();
    return JSON.parse(bytes.toString("utf8", 0, length));
  } finally {
    closeSync(fd);
  }
};
