import { createElement, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import * as mod from './namespace-badge'

/**
 * NamespaceBadge renders a styled pill for GLOBAL or TEAM namespaces.
 *
 * When `namespaceSlug` is supplied it becomes a router link to that
 * namespace page; without it the badge stays a plain span. The link
 * variant also has to stop click propagation, because callers nest it
 * inside larger clickable regions (skill cards, namespace cards) where
 * a bubbling click would navigate somewhere else.
 */

const linkProps: { to?: string; params?: Record<string, string>; onClick?: (event: unknown) => void } = {}

vi.mock('@tanstack/react-router', () => ({
  Link: ({ to, params, onClick, children, className }: {
    to: string
    params: Record<string, string>
    onClick: (event: unknown) => void
    children: ReactNode
    className?: string
  }) => {
    linkProps.to = to
    linkProps.params = params
    linkProps.onClick = onClick
    return createElement(
      'a',
      { href: `${to.replace('$namespace', params.namespace)}`, 'data-testid': 'ns-link', className },
      children,
    )
  },
}))

describe('namespace-badge module exports', () => {
  it('exports the NamespaceBadge component', () => {
    expect(mod.NamespaceBadge).toBeDefined()
    expect(typeof mod.NamespaceBadge).toBe('function')
  })
})

describe('NamespaceBadge rendering', () => {
  it('renders a plain span when no namespaceSlug is provided', () => {
    const html = renderToStaticMarkup(createElement(mod.NamespaceBadge, { type: 'TEAM', name: '@team-a' }))

    expect(html).not.toContain('data-testid="ns-link"')
    expect(html).toContain('@team-a')
  })

  it('links to the namespace page when namespaceSlug is provided', () => {
    const html = renderToStaticMarkup(
      createElement(mod.NamespaceBadge, { type: 'TEAM', name: '@team-a', namespaceSlug: 'team-a' }),
    )

    expect(html).toContain('data-testid="ns-link"')
    expect(html).toContain('href="/space/team-a"')
    expect(linkProps.to).toBe('/space/$namespace')
    expect(linkProps.params).toEqual({ namespace: 'team-a' })
  })

  it('uses the slug rather than the display label for the href', () => {
    // name is a localized label ("全局" / "团队") on most call sites, so the
    // href must never be derived from it.
    const html = renderToStaticMarkup(
      createElement(mod.NamespaceBadge, { type: 'GLOBAL', name: '全局', namespaceSlug: 'global' }),
    )

    expect(html).toContain('href="/space/global"')
    expect(html).not.toContain('%E5%85%A8%E5%B1%80')
  })

  it('stops click propagation so enclosing clickable regions do not hijack the click', () => {
    renderToStaticMarkup(
      createElement(mod.NamespaceBadge, { type: 'TEAM', name: '@team-a', namespaceSlug: 'team-a' }),
    )

    let propagated = true
    linkProps.onClick?.({ stopPropagation: () => { propagated = false } })

    expect(propagated).toBe(false)
  })
})