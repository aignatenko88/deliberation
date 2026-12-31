/** What the band knows about a review. */
export type Review = {
  id?: string
  /** Of a sample. */
  name?: string
  /** Signs in place of banners, and nothing moves. */
  isMinimal?: boolean
  step: 'verdict' | 'asking' | 'reading' | 'checking' | 'fixing' | 'unknown'
  round: number
  reviewer: string
  size: number
  usual: { low: number; high: number } | null
  since: number
  last: { round: number; found: number; fixed: number; rejected: number; postponed: number; spoke: string; silent: string } | null
  /** Who answered in the last round, and what they found. */
  voices: { spoke: string; silent: string; found: number; isConditional: boolean; isYes: boolean } | null
  fixes: number
  /** Who failed so often that the run ends. */
  absent?: string
  /** They said nothing at all. */
  isMute?: boolean
  end?: 'agreed' | 'yourTurn' | 'decided' | 'failed' | 'unclear' | 'brokenOff'
  open?: number
  conditions?: number
  silent?: string
}

declare module 'claude-code' {
  interface PluginState {
    deliberation: { review: Review | null; now: number; hint: boolean; sample: Review | null; redrawn: number }
  }
}
