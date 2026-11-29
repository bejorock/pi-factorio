import { spawnSync } from "node:child_process";
import { closeSync, constants, existsSync, fstatSync, linkSync, lstatSync, openSync, unlinkSync, writeFileSync, type Stats } from "node:fs";

const flock = process.platform === "linux" && ["/usr/bin/flock", "/bin/flock"].find(existsSync);
const sameFile = (left: Stats, right: Stats) => left.dev === right.dev && left.ino === right.ino;
const code = (error: unknown) => (error as NodeJS.ErrnoException).code;

function legacyConflict(path: string): Error {
  return new Error(`A recoverable workflow already owns this session, or a legacy lock survived a crash. Close other copies of Pi, verify the former owner has exited, then remove only the legacy marker at ${path} and reopen this session. Factorio cannot verify this lock automatically.`);
}

function claimLegacy(path: string): () => void {
  let fd: number;
  try { fd = openSync(path, "wx", 0o600); }
  catch (error) { if (code(error) === "EEXIST") throw legacyConflict(path); throw error; }
  try { writeFileSync(fd, `${process.pid}\n`); }
  catch (error) { unlinkSync(path); throw error; }
  finally { closeSync(fd); }
  return () => unlinkSync(path);
}

/** The stable kernel-lock inode is never unlinked. Older Factorio versions still see the legacy marker. */
export function claimJournal(sessionFile: string): () => void {
  const marker = `${sessionFile}.factorio-workflow.lock`;
  let release: () => void;
  if (!flock) release = claimLegacy(marker);
  else {
    const path = `${sessionFile}.factorio-workflow.flock`;
    const fd = openSync(path, constants.O_RDWR | constants.O_CREAT | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
    try {
      const inode = fstatSync(fd);
      if (!inode.isFile() || inode.uid !== process.getuid?.()) throw new Error("Cannot safely open the workflow lock file.");
      // flock(2) locks the shared open file description, so Pi retains the lock when flock exits.
      const result = spawnSync(flock, ["-n", "-E", "75", "3"], { stdio: ["ignore", "ignore", "ignore", fd], timeout: 2_000 });
      if (result.status === 75) throw new Error("A recoverable workflow already owns this session. Close the other Pi instance or wait for it to finish.");
      if (result.status !== 0) throw new Error("Could not acquire the workflow lock safely on this filesystem. No workflow was started.");
      if (!sameFile(inode, lstatSync(path))) throw new Error("The workflow lock file changed while acquiring it.");
      try { linkSync(path, marker); }
      catch (error) {
        if (code(error) !== "EEXIST") throw error;
        // Only reuse a marker for this same inode. Holding the kernel lock proves
        // no previous holder is still writing; a PID-only legacy marker proves nothing.
        if (!sameFile(inode, lstatSync(marker))) throw legacyConflict(marker);
      }
      release = () => {
        try {
          if (sameFile(inode, lstatSync(marker))) unlinkSync(marker);
        } catch (error) { if (code(error) !== "ENOENT") throw error; }
        finally { closeSync(fd); }
      };
    } catch (error) { closeSync(fd); throw error; }
  }
  let released = false;
  return () => {
    if (!released) { released = true; release(); }
  };
}
