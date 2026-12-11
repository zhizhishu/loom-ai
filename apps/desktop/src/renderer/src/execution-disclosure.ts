import { useCallback, useState } from 'react'

/**
 * A disclosure that follows a default until the reader sets it, then keeps the reader's choice
 * (Mikka `components/coordinator/reply-activity.tsx:38-48` `useFollowedOpen`).
 *
 * One spelling for both levels of the chat's tool activity: a single call follows its own state
 * (running or waiting), the run's tool host follows whether the run is live. Each therefore closes
 * once its work ends — and never again after the reader opens or closes it themselves.
 */
export function followedDisclosureOpen(choice: boolean | null, fallback: boolean): boolean {
  return choice ?? fallback
}

/** Local state for the same rule; a component that caches its choice keeps the pure form instead. */
export function useFollowedDisclosure(fallback: boolean): [boolean, (open: boolean) => void] {
  const [choice, setChoice] = useState<boolean | null>(null)
  const choose = useCallback((open: boolean) => setChoice(open), [])
  return [followedDisclosureOpen(choice, fallback), choose]
}
