/** What the band knows about a review. */
export type Review = {
  step: 'verdict' | 'reading' | 'checking' | 'fixing'
  round: number
  reviewer: string
  usual: { low: number; high: number } | null
  since: number
  last: { round: number; found: number; fixed: number; rejected: number } | null
  found: number
  fixes: number
  end?: 'agreed' | 'yourTurn' | 'decided' | 'failed' | 'unclear' | 'brokenOff'
  /** How it ended, as the user should read it. */
  say?: string
  isTold?: boolean
  open?: number
  conditions?: number
  isSilent?: boolean
}

declare module 'claude-code' {
  interface PluginState {
    deliberation: { review: Review | null; now: number }
  }
}
