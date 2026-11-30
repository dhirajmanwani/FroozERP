/**
 * When the sign-in screen offers its own "Close & Exit" button (owner's question, 30 Nov 2026:
 * "upar cross se hi app band ho jata he toh close and exit ka kya role").
 *
 * The window's own cross closes FroozERP and stops its local service (src-tauri/src/lib.rs,
 * `CloseRequested` -> `stop_owned_backend`), exactly what the button did. The button only has a job
 * when the counter screen lock is on: the window is then fullscreen with no title bar and no cross,
 * the cross is refused anyway, and the button is the way out, behind the Owner's exit code.
 *
 * So it is shown only in the desktop app with the lock on. In a browser it never worked (a page
 * cannot close a tab it did not open).
 */
export const showSignInExitButton = ({ shellHasKioskLock = false, fullscreenLockEnabled = false } = {}) =>
  shellHasKioskLock === true && fullscreenLockEnabled === true;
