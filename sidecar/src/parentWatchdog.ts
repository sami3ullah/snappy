/**
 * Parent-death watchdog.
 *
 * The Shell owns the process tree (ADR-0006): on a clean quit it terminates the
 * Sidecar directly. But if the Shell *crashes*, it can't run any teardown, and
 * the Sidecar (plus, later, the local Runtimes it spawns) would be left orphaned
 * holding memory. This watchdog closes that gap from the child's side: it polls
 * the Shell's process id and exits the moment the Shell is gone.
 *
 * On Unix an orphaned child is reparented to launchd (pid 1), so a change of our
 * own parent pid to 1 is the other unmistakable signal that the Shell died.
 */

const PARENT_LIVENESS_POLL_INTERVAL_MS = 2000;

/**
 * Starts polling for the death of the process identified by `shellProcessId`.
 * When the Shell is detected to be gone, `onParentDeath` runs (to tear down
 * anything the Sidecar owns) and the process exits.
 *
 * Returns a stop function that cancels the watchdog - used on a clean shutdown
 * so the timer doesn't keep the event loop alive.
 */
export function startParentDeathWatchdog(
  shellProcessId: number,
  onParentDeath: () => void,
): () => void {
  const pollTimer = setInterval(() => {
    if (!isShellStillAlive(shellProcessId)) {
      console.error(`[watchdog] Shell process ${shellProcessId} is gone; shutting down Sidecar.`);
      onParentDeath();
      process.exit(0);
    }
  }, PARENT_LIVENESS_POLL_INTERVAL_MS);

  // Don't let the watchdog timer itself keep the process alive if everything
  // else has finished.
  pollTimer.unref();

  return () => clearInterval(pollTimer);
}

/**
 * Reports whether the Shell is still running. `process.kill(pid, 0)` sends no
 * signal - it only probes existence: it throws `ESRCH` when the pid is gone, and
 * `EPERM` when the pid exists but we may not signal it (still "alive"). A parent
 * pid of 1 means we were reparented to launchd, i.e. the Shell already died.
 */
function isShellStillAlive(shellProcessId: number): boolean {
  if (process.ppid === 1) {
    return false;
  }

  try {
    process.kill(shellProcessId, 0);
    return true;
  } catch (error) {
    const errnoCode = (error as NodeJS.ErrnoException).code;
    return errnoCode === "EPERM";
  }
}
