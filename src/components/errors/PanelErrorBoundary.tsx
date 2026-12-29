import { Component, type ErrorInfo, type ReactNode } from 'react'
import { reportAppError } from '@/utils/globalErrorHandlers'
import { PanelFallback } from './PanelFallback'

interface Props {
  /** Panel name shown in the fallback and attached to the error report. */
  panel: string
  children: ReactNode
}

interface State {
  error: Error | null
  resetKey: number
}

/**
 * Catches a render/lifecycle crash inside one major panel (sequencer,
 * arrangement, rack/mixer, modal hosts for Voice Designer + TTS) and shows a
 * recoverable fallback in its place, so the rest of the app — and audio,
 * which lives in worklets outside React — keeps running.
 */
export class PanelErrorBoundary extends Component<Props, State> {
  state: State = { error: null, resetKey: 0 }

  static getDerivedStateFromError(error: Error): Partial<State> {
    return { error }
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    reportAppError(error, { source: 'error-boundary', panel: this.props.panel, componentStack: info.componentStack ?? undefined })
  }

  private retry = () => {
    this.setState((s) => ({ error: null, resetKey: s.resetKey + 1 }))
  }

  render(): ReactNode {
    const { error, resetKey } = this.state
    if (error) {
      return (
        <PanelFallback
          panel={this.props.panel}
          title={`${this.props.panel} crashed`}
          message={error.message || String(error)}
          onRetry={this.retry}
        />
      )
    }
    return <div key={resetKey} className="contents">{this.props.children}</div>
  }
}
