import { Component, useEffect, useState, type ReactNode } from 'react'

// Keep the last-resort UI independent of workspace, storage and language providers.
export function StartupFailure({ message }: { message: string }) {
  return <main className="language-bootstrap" role="alert">
    <span>{message}</span>
    <button type="button" onClick={() => window.location.reload()}>重新加载</button>
  </main>
}

export function StartupProgress({ message }: { message: string }) {
  const [slow, setSlow] = useState(false)
  useEffect(() => {
    const timer = setTimeout(() => setSlow(true), 30_000)
    return () => clearTimeout(timer)
  }, [])
  if (slow) return <StartupFailure message="加载时间过长，请检查网络后重试。" />
  return <main className="language-bootstrap" role="status" aria-busy="true">{message}</main>
}

export class WebErrorBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false }
  static getDerivedStateFromError() { return { failed: true } }
  render() {
    return this.state.failed ? <StartupFailure message="LOOM 页面出错，请重新加载。" /> : this.props.children
  }
}
