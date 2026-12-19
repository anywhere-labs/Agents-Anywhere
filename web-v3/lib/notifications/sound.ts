"use client"

// Subtle synthesized Web Audio chimes for live notifications (zero external audio assets).

export type NotificationSoundKind = "approval" | "question" | "complete" | "error"

let sharedAudioCtx: AudioContext | null = null

function getAudioContext(): AudioContext | null {
  if (typeof window === "undefined") return null
  const Ctor =
    window.AudioContext ??
    (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
  if (!Ctor) return null
  if (!sharedAudioCtx || sharedAudioCtx.state === "closed") {
    try {
      sharedAudioCtx = new Ctor()
    } catch {
      return null
    }
  }
  return sharedAudioCtx
}

interface ToneStep {
  freq: number
  startOffset: number
  duration: number
  gain: number
  type: OscillatorType
}

const CHIME_PATTERNS: Record<NotificationSoundKind, readonly ToneStep[]> = {
  // Warm ascending fifth: calm, unobtrusive completion chime
  complete: [
    { freq: 659.25, startOffset: 0, duration: 0.14, gain: 0.075, type: "sine" },
    { freq: 987.77, startOffset: 0.1, duration: 0.22, gain: 0.065, type: "sine" },
  ],
  // Crisp attention double-chime for approval / confirmation needed
  approval: [
    { freq: 783.99, startOffset: 0, duration: 0.13, gain: 0.085, type: "triangle" },
    { freq: 1046.5, startOffset: 0.12, duration: 0.24, gain: 0.08, type: "sine" },
  ],
  // Soft single chime for non-blocking agent questions (only when explicitly enabled)
  question: [
    { freq: 739.99, startOffset: 0, duration: 0.16, gain: 0.055, type: "sine" },
  ],
  // Soft descending minor interval for error notices
  error: [
    { freq: 440, startOffset: 0, duration: 0.14, gain: 0.075, type: "triangle" },
    { freq: 349.23, startOffset: 0.13, duration: 0.22, gain: 0.07, type: "triangle" },
  ],
}

export async function playNotificationChime(kind: NotificationSoundKind = "complete"): Promise<boolean> {
  const ctx = getAudioContext()
  if (!ctx) return false
  try {
    if (ctx.state === "suspended") {
      await ctx.resume()
    }
    if (ctx.state !== "running") return false
    const now = ctx.currentTime
    for (const step of CHIME_PATTERNS[kind]) {
      const osc = ctx.createOscillator()
      const amp = ctx.createGain()
      osc.type = step.type
      osc.frequency.setValueAtTime(step.freq, now + step.startOffset)

      // Smooth attack & exponential decay to eliminate clicks.
      amp.gain.setValueAtTime(0.0001, now + step.startOffset)
      amp.gain.linearRampToValueAtTime(step.gain, now + step.startOffset + 0.015)
      amp.gain.exponentialRampToValueAtTime(0.0001, now + step.startOffset + step.duration)

      osc.connect(amp)
      amp.connect(ctx.destination)
      osc.start(now + step.startOffset)
      osc.stop(now + step.startOffset + step.duration + 0.02)
    }
    return true
  } catch {
    return false
  }
}
