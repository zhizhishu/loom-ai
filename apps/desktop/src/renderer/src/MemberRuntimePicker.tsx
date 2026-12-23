import type { CSSProperties } from 'react'
import type { AdapterKind } from '@contracts'
import { PRODUCT_RUNTIME_LOGOS } from './runtime-products'

export function RuntimeGlyph({
  kind
}: {
  kind: AdapterKind | '' | null
}): React.JSX.Element {
  const monochrome =
    kind && ['opencode-cli', 'cursor-agent', 'grok-build', 'cline-cli', 'pi'].includes(kind)
  const surface =
    kind && ['qwen-code', 'qoder-cli', 'kimi-code-cli'].includes(kind)
  return (
    <span
      className={`member-runtime-glyph ${surface ? 'needs-surface' : ''}`}
      aria-hidden="true"
    >
      {kind ? (
        monochrome ? (
          <span
            className="member-runtime-logo-mask"
            style={
              {
                '--runtime-logo': `url("${PRODUCT_RUNTIME_LOGOS[kind]}")`
              } as CSSProperties
            }
          />
        ) : (
          <img src={PRODUCT_RUNTIME_LOGOS[kind]} alt="" draggable={false} />
        )
      ) : (
        <svg
          viewBox="0 0 20 20"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.4"
        >
          <rect x="3" y="3" width="14" height="14" rx="4" />
          <path d="M6 10h8" />
        </svg>
      )}
    </span>
  )
}
