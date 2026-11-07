export const onboarding = {
  agents: ["Codex", "Claude Code", "DSH"],
  // Self-hosted builds leave these empty: the slides hide the links instead of
  // sending users to vendor infrastructure.
  downloadsUrl: "",
  learnMoreUrl: "",
} as const

export const steps = [
  { id: "welcome", label: "认识 Agent" },
  { id: "device", label: "配置设备" },
  { id: "phone", label: "连接手机" },
  { id: "complete", label: "准备就绪" },
] as const

export type DialogKind = "phone" | "skip"

export type SlideProps = {
  onNext: () => void
}
