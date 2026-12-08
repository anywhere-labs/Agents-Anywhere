import { cn } from "@/lib/utils"

/** Page title row: a large title on the left, page actions on the right. */
export function PageHeader({
  title,
  description,
  actions,
  className,
  children,
}: {
  title: React.ReactNode
  description?: React.ReactNode
  actions?: React.ReactNode
  className?: string
  /** Under the description, in the title's column: a page's own summary (the drive's usage). */
  children?: React.ReactNode
}) {
  return (
    <div
      className={cn(
        "flex flex-wrap items-start justify-between gap-x-6 gap-y-4",
        className
      )}
    >
      <div className="min-w-0 max-w-full">
        <h1 className="font-heading text-2xl font-semibold tracking-tight break-words text-balance">
          {title}
        </h1>
        {description && (
          <p className="mt-2 text-sm text-muted-foreground break-words text-pretty">{description}</p>
        )}
        {children}
      </div>
      {actions && (
        <div className="flex min-w-0 max-w-full flex-wrap items-center gap-2">{actions}</div>
      )}
    </div>
  )
}

/** Centered column every console page sits in. */
export function PageContainer({
  className,
  ...props
}: React.ComponentProps<"div">) {
  return (
    <div
      className={cn(
        "mx-auto flex w-full min-w-0 max-w-5xl flex-col gap-8 px-4 pt-8 pb-10 sm:px-6 sm:pt-10 md:px-10",
        className
      )}
      {...props}
    />
  )
}

/** Borderless standalone icon, title and hint for an empty list or page. */
export function EmptyState({
  icon: Icon,
  title,
  description,
  action,
}: {
  icon: React.ComponentType<{ className?: string }>
  title: React.ReactNode
  description?: React.ReactNode
  action?: React.ReactNode
}) {
  return (
    <div className="flex flex-col items-center px-6 py-16 text-center">
      <Icon className="size-8 stroke-[1.5] text-muted-foreground" />
      <p className="mt-4 text-base font-medium">{title}</p>
      {description && (
        <p className="mt-1.5 max-w-sm text-sm text-muted-foreground">
          {description}
        </p>
      )}
      {action && <div className="mt-5">{action}</div>}
    </div>
  )
}
