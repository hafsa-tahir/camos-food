import { useSyncExternalStore } from 'react'

const noopSubscribe = () => () => {}

/**
 * Value that only exists in the browser (time zone, localStorage, ...). During server render and
 * hydration the supplied fallback is used, then the real value is read without a flash of wrong data
 * and without calling setState inside an effect.
 * getClient must return a primitive / stable value.
 */
export function useClientValue<T>(getClient: () => T, serverFallback: T): T {
  return useSyncExternalStore(noopSubscribe, getClient, () => serverFallback)
}

/** False on the server and during hydration, true afterwards (replaces the mounted-flag effect). */
export function useMounted(): boolean {
  return useClientValue(() => true, false)
}
