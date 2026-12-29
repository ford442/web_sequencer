/** What stands in for a panel that cannot draw: what happened, and a way to try again. */
export function PanelFallback({ panel, title, message, onRetry }: {
  panel: string
  title: string
  message: string
  /** Absent while a retry is already on its way. */
  onRetry?: () => void
}) {
  return (
    <div
      role="alert"
      data-testid={`panel-error-${panel}`}
      className="m-2 rounded border border-red-700/60 bg-red-950/40 p-3 font-mono text-xs text-red-200"
    >
      <div className="mb-1 uppercase tracking-widest text-red-300">{title}</div>
      <div className="mb-2 break-words text-red-200/80">{message}</div>
      {onRetry && (
        <button
          type="button"
          onClick={onRetry}
          className="rounded border border-red-500 px-2 py-1 text-red-100 hover:bg-red-800/50"
        >
          Reload panel
        </button>
      )}
    </div>
  )
}
