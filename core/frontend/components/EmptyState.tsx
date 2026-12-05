import React from "react"
import { AlertCircle, ArrowRight } from "lucide-react"
import { cn } from "@/lib/utils"
import { Link } from "react-router-dom"
import { buttonVariants } from "@/components/ui/button"

export interface EmptyStateAction {
  label: string
  onClick?: () => void
  href?: string
  icon?: any
}

interface EmptyStateProps {
  title: string
  description: string
  icon?: any
  badge?: string
  action?: EmptyStateAction
  secondaryAction?: EmptyStateAction
  className?: string
  children?: React.ReactNode
}

export function EmptyState({
  title,
  description,
  icon: Icon = AlertCircle,
  badge,
  action,
  secondaryAction,
  className,
  children,
}: EmptyStateProps) {
  return (
    <div
      className={cn(
        "flex flex-col items-center justify-center p-8 sm:p-12 text-center rounded-2xl border border-dashed border-border bg-card/70 transition-colors",
        className
      )}
      role="status"
    >
      {badge && (
        <span className="mb-3 text-[11px] font-mono font-semibold uppercase tracking-[0.16em] text-muted-foreground">
          {badge}
        </span>
      )}

      <div className="size-12 rounded-2xl bg-muted/70 border border-border flex items-center justify-center text-muted-foreground mb-4">
        <Icon className="size-5 stroke-[1.75]" />
      </div>

      <h3 className="text-base font-semibold text-foreground tracking-tight mb-2 max-w-md">
        {title}
      </h3>

      <p className="text-sm text-muted-foreground leading-relaxed measure-card mb-6">
        {description}
      </p>

      {(action || secondaryAction) && (
        <div className="flex flex-wrap items-center justify-center gap-3">
          {action && (
            action.href ? (
              <Link
                to={action.href}
                className={cn(buttonVariants({ variant: "default", size: "default" }), "font-semibold")}
              >
                {action.icon && <action.icon className="size-4" />}
                <span>{action.label}</span>
                <ArrowRight className="size-3.5" />
              </Link>
            ) : (
              <button
                type="button"
                onClick={action.onClick}
                className={cn(buttonVariants({ variant: "default", size: "default" }), "font-semibold")}
              >
                {action.icon && <action.icon className="size-4" />}
                <span>{action.label}</span>
                <ArrowRight className="size-3.5" />
              </button>
            )
          )}

          {secondaryAction && (
            secondaryAction.href ? (
              <Link
                to={secondaryAction.href}
                className={cn(buttonVariants({ variant: "outline", size: "default" }), "font-medium")}
              >
                {secondaryAction.icon && <secondaryAction.icon className="size-4" />}
                <span>{secondaryAction.label}</span>
              </Link>
            ) : (
              <button
                type="button"
                onClick={secondaryAction.onClick}
                className={cn(buttonVariants({ variant: "outline", size: "default" }), "font-medium")}
              >
                {secondaryAction.icon && <secondaryAction.icon className="size-4" />}
                <span>{secondaryAction.label}</span>
              </button>
            )
          )}
        </div>
      )}

      {children}
    </div>
  )
}
