export const REPLY_GESTURES = ['nod', 'thanks', 'greet', 'curious', 'reassure'] as const
export type ReplyGesture = (typeof REPLY_GESTURES)[number]

export const REPLY_GESTURE_MS = 840
export interface ReplyGestureCue {
  readonly action: ReplyGesture
  readonly at: number
}

export function chooseReplyGesture(
  kind: string | undefined,
  replyKind: string | undefined,
  spokenText: string,
): ReplyGesture | undefined {
  if (replyKind === 'reaction') return undefined
  if (/抱歉|很遗憾|请节哀|难过|不舒服|有危险|注意安全|小心受伤|对不起/.test(spokenText)) return 'reassure'
  if (replyKind === 'clarification') return 'curious'
  if (kind === 'gift' || kind === 'follow' || kind === 'fansclub' || kind === 'share' ||
      /谢谢|感谢|多谢|辛苦了/.test(spokenText)) return 'thanks'
  if (kind === 'join' || /^(?:大家好|早上好|晚上好|你好|欢迎)/.test(spokenText)) return 'greet'
  if (/[？?][」”’"'）)]*$/.test(spokenText.trim())) return 'curious'
  return 'nod'
}

export function readReplyGestureCue(input: unknown, sampledAt: number): ReplyGestureCue | undefined {
  if (!input || typeof input !== 'object') return undefined
  const { action, at } = input as Partial<ReplyGestureCue>
  if (!REPLY_GESTURES.includes(action as ReplyGesture) || typeof at !== 'number' ||
      !Number.isSafeInteger(at) || at > sampledAt || sampledAt - at >= REPLY_GESTURE_MS) return undefined
  return { action: action as ReplyGesture, at }
}
