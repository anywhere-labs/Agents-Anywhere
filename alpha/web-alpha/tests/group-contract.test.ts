import { describe, expect, it } from "vitest"
import reducer from "../../contracts/aa-chat-v1/reducer-vectors.json"
import projector from "../../contracts/aa-chat-v1/projector-vectors.json"
import type { ChatEvent, RoomSnapshotPayload, RoomWatchFrame } from "@/lib/generated/chat"
import { collectArtifacts } from "@/lib/groups/artifacts"
import { reduceRoomState } from "@/lib/groups/reducer"
import { projectHumanTimeline } from "@/lib/groups/projector"

describe("aa.chat.v1 shared contracts", () => {
  for (const sample of projector.vectors)
    it(sample.id, () => {
      expect(projectHumanTimeline(sample.events as ChatEvent[], sample.viewer_user_id)).toEqual(
        sample.expected_rows
      )
    })
  for (const sample of reducer.vectors)
    it(sample.id, () => {
      let state = reduceRoomState(null, {
        type: "snapshot",
        snapshot: sample.initial_state as unknown as RoomSnapshotPayload,
      })
      for (const frame of sample.frames) state = reduceRoomState(state, frame as RoomWatchFrame)
      if (!state) throw Error("snapshot was lost")
      const { events, participants, deliveries, viewer_capabilities } = state
      const interactions = events.filter((e) => e.interaction)
      expect({
        room_id: state.room.id,
        has_more_before: state.has_more_before,
        event_ids: events.map((e) => e.id),
        event_seqs: events.map((e) => e.seq),
        artifact_archived_at: Object.fromEntries(
          events.flatMap((e) => collectArtifacts(e).map((file) => [e.id, file.archivedAt]))
        ),
        participant_ids: participants.map((p) => p.id),
        participant_activities: Object.fromEntries(participants.map((p) => [p.id, p.activity])),
        delivery_statuses: Object.fromEntries(deliveries.map((d) => [d.id, d.status])),
        publication: Object.fromEntries(deliveries.map((d) => [d.id, d.completion?.publication])),
        read_cursor_seq: state.read_cursor?.last_read_seq,
        accessible_device_ids: viewer_capabilities?.accessible_device_ids,
        interaction_statuses: Object.fromEntries(interactions.map((e) => [e.id, e.interaction?.status])),
        interaction_result_codes: Object.fromEntries(
          interactions.map((e) => [e.id, e.interaction?.result_code])
        ),
        can_open_interaction: Object.fromEntries(
          interactions.map((e) => [e.id, !!e.interaction?.can_open_interaction])
        ),
        derived_viewer_can_answer_inline: Object.fromEntries(
          interactions.map((e) => [e.id, !!e.interaction?.can_answer_inline])
        ),
        derived_viewer_can_open_native: Object.fromEntries(
          participants.map((p) => [p.id, !!p.subject.aap_session])
        ),
      }).toMatchObject(sample.expected)
    })
})
