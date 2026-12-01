// flock(2) through libc (bun:ffi): the advisory lock Synaps itself takes on its config (fs4 →
// flock on Linux). It belongs to an open file description, so two opens of one file conflict even
// within a process, and the kernel drops it when the last descriptor closes: a crashed holder's
// lock goes with it.
export const LOCK_EX = 2, LOCK_NB = 4, LOCK_UN = 8;

let fn: ((fd: number, op: number) => number) | null | undefined;
/** flock, or null where libc can't be loaded (then nothing that needs it may proceed). */
export function libcFlock(): ((fd: number, op: number) => number) | null {
  if (fn !== undefined) return fn;
  try {
    const { dlopen, FFIType } = require("bun:ffi");
    const lib = dlopen("libc.so.6", { flock: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 } });
    fn = (fd, op) => lib.symbols.flock(fd, op);
  } catch {
    fn = null;
  }
  return fn;
}
