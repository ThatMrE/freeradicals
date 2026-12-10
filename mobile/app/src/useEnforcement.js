import { useEffect } from 'react';
import { AppState, Platform } from 'react-native';

import { android } from './native.js';

/**
 * Turns enforcement on when the OS has actually granted it.
 *
 * Nothing blocks anything until FeedGateService is running, and the service is
 * only worth running once both special permissions exist: without usage access
 * it cannot see which app is in front, and without display-over-other-apps it
 * cannot launch the block screen from the background. Starting it anyway would
 * put a permanent notification on the user's phone in exchange for nothing.
 *
 * Both are granted by hand in Settings, which means the user leaves the app to
 * grant them and comes back — so the check runs again every time the app
 * returns to the foreground, not only at launch. A permission can also be taken
 * away the same way, which is why this stops the watcher as well as starting
 * it.
 */
export function useEnforcement() {
  useEffect(() => {
    if (Platform.OS !== 'android') return undefined;

    let alive = true;
    const sync = async () => {
      const { usageAccess, overlay } = await android.permissions();
      if (!alive) return;
      if (usageAccess && overlay) android.startWatching();
      else android.stopWatching();
    };

    sync();
    const subscription = AppState.addEventListener('change', (state) => {
      if (state === 'active') sync();
    });

    return () => {
      alive = false;
      subscription.remove();
    };
  }, []);
}
