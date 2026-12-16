// Module-level navigation guard.
// The SM feedback form registers itself when dirty; handleMenuClick checks
// before navigating so the 3-option modal appears on any sidebar click.

type Guard = {
  isDirty: () => boolean;
  triggerModal: (onProceed: () => void) => void;
};

let _guard: Guard | null = null;

export function registerNavGuard(g: Guard) { _guard = g; }
export function unregisterNavGuard() { _guard = null; }

/** Returns true (and shows the modal) if a dirty guard is active. */
export function interceptNav(onProceed: () => void): boolean {
  if (_guard && _guard.isDirty()) {
    _guard.triggerModal(onProceed);
    return true;
  }
  return false;
}
