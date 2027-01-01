/** Who answered in a round, and what they found. */
export type Voices = { spoke: string; silent: string; finders: string; found: number; isConditional: boolean; isYes: boolean; isOne: boolean; isOneFinder: boolean }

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
  names: string[]
  usual: { low: number; high: number } | null
  /** When the step in work began, or when the review ended. */
  since: number
  startedAt: number
  roundAt: number
  /** The steps of this round that are over. */
  done: { what: 'verdict' | 'reading' | 'checking'; /** Null when nobody measured it. */ ms: number | null; voices: Voices | null }[]
  /** All rounds before this one, together. */
  earlier: { from: number; to: number; ms: number; found: number; fixed: number; rejected: number; postponed: number; silent: string; silences: number; /** Nobody has answered in any of them. */ isMute: boolean } | null
  /** The start of a wait that was broken off. */
  askedAt?: number
  last: { round: number; found: number; fixed: number; /** Of the reviewers' points and of Claude's own. */ totalFixes: number; rejected: number; postponed: number; spoke: string; silent: string } | null
  voices: Voices | null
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
    deliberation: { steps: Review | null; away: { call: { action: string; sessionId?: string }; host: string } | null; now: number; hint: boolean; sample: Review | null; redrawn: number; folded: { stage: string; isOpen: boolean } | null }
  }
}
