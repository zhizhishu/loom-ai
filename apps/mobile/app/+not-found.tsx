import { Redirect } from 'expo-router'

/** Defense-in-depth inside `RootLayout`: any unmatched route stays in-layout and returns home. */
export default function NotFoundRedirect() {
  return <Redirect href="/" />
}
