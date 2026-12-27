/** Real Connector boundary for the Python LocalRouter integration test. No credentials in argv. */
import { createInterface } from "node:readline";
import { Mesh, Router } from "meshcall";
import { DeviceGate } from "../src/security/device-gate.js";
import { StateDb } from "../src/storage/state-db.js";
import { ChatActivityReporter } from "../src/host/chat-activity-reporter.js";
import { ChatInteractions } from "../src/runtime/agents/hub/chat-interactions.js";
import { fixtureService, snapshot } from "./chat-aap-fixture.js";

const input = createInterface({ input: process.stdin })[Symbol.asyncIterator]();
const { url, deviceId, token, userId, dir } = JSON.parse((await input.next()).value!);
const db = new StateDb(dir);
db.upsertProfileBinding("chat", "https://example.test", userId, {
  enrollOnline: true,
  mode: "normal",
  deviceId,
  deviceSecret: "test",
  deviceName: "test",
  e2ePublicKey: "",
  e2ePrivateKey: "",
  allowMcp: false,
  allowCloudMcp: false,
  allowLocalMcp: false,
});
db.setActiveProfileId("chat");
const gate = new DeviceGate({ stateDb: db });
const mesh = new Mesh(new Router(url), { token });
const reporter = new ChatActivityReporter({ getContext: () => ({ deviceId, mesh, mode: "normal" }) });
const tracker = new ChatInteractions();
let finish!: () => void;
const answered = new Promise<void>((resolve) => {
  finish = resolve;
});
const service = fixtureService(
  (req) => {
    console.log(JSON.stringify(req));
    if (req.delivery !== "auto") return;
    reporter.handleSessionSendAccepted({
      sessionId: req.session_id,
      clientMsgId: req.client_msg_id,
      occurredAt: new Date().toISOString(),
      chatTurn: {
        onInteract: tracker.forSession(req.session_id),
        result: { outcome: "started", turn_id: "t1", item_id: "i1" },
        async *watch() {
          yield {
            type: "snapshot",
            snapshot: {
              ...snapshot,
              turns: [
                { id: "t1", seq: 1, status: "running", started_at: new Date().toISOString(), items: [] },
              ],
            },
          };
          await answered;
          yield {
            type: "snapshot",
            snapshot: {
              ...snapshot,
              interactions: [],
              turns: [
                {
                  id: "t1",
                  seq: 1,
                  status: "completed",
                  started_at: new Date().toISOString(),
                  items: [
                    { type: "message", seq: 1, id: "m1", parts: [{ type: "text", text: "PRIVATE ANSWER" }] },
                  ],
                },
              ],
            },
          };
        },
      },
    });
  },
  (req) =>
    tracker.interact(req.session_id, req.interaction_id, async () => {
      finish();
      await new Promise<void>((resolve) => setImmediate(resolve));
      return { resolved: true };
    }),
);
mesh.mount(service, {
  instanceId: deviceId,
  acceptTunnels: true,
  strict: true,
  accessLog: false,
  interceptors: [gate.createRemoteInterceptor()],
});
const server = await mesh.startServing({ instanceId: deviceId, strict: true, accessLog: false });
console.log("ready");
await input.next();
reporter.dispose();
await server.close({ drain: false });
await mesh.close();
gate.dispose();
db.close();
