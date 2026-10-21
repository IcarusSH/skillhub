import { Link } from '@tanstack/react-router'
import { cn } from '@/shared/lib/utils'

interface NamespaceBadgeProps {
  type: 'GLOBAL' | 'TEAM'
  name: string
  className?: string
  /**
   * Namespace slug. When present the badge becomes a link to that
   * namespace's page; when absent it stays a plain label. Callers that
   * already sit on the namespace page (namespace headers) or use the
   * badge as a type indicator next to a title (skill detail) leave this
   * unset so they do not produce a self-link.
   *
   * Note: {@link name} is a display label ("全局" / "@team-a") and is not
   * safe to build a URL from — pass the slug explicitly.
   */
  namespaceSlug?: string
}

const badgeClassName = (type: NamespaceBadgeProps['type']) =>
  cn(
    'inline-flex items-center rounded-full px-3 py-1 text-xs font-medium border transition-colors',
    type === 'GLOBAL'
      ? 'bg-emerald-500/10 text-emerald-400 border-emerald-500/20 hover:bg-emerald-500/15'
      : 'bg-accent/10 text-accent border-accent/20 hover:bg-accent/15',
  )

export function NamespaceBadge({ type, name, className, namespaceSlug }: NamespaceBadgeProps) {
  if (!namespaceSlug) {
    return <span className={cn(badgeClassName(type), className)}>{name}</span>
  }

  return (
    <Link
      to="/space/$namespace"
      params={{ namespace: namespaceSlug }}
      // Skill cards nest this badge inside an already-clickable region;
      // without stopPropagation a click would bubble to the card and
      // navigate to the skill detail page instead of the namespace.
      onClick={(event) => event.stopPropagation()}
      className="rounded-full focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"
    >
      <span className={cn(badgeClassName(type), className)}>{name}</span>
    </Link>
  )
}
