/** Real Connector boundary for the Python LocalRouter integration test. No credentials in argv. */
import { createInterface } from "node:readline";
import { Mesh, Router } from "meshcall";
import { DeviceGate } from "../src/security/device-gate.js";
import { StateDb } from "../src/storage/state-db.js";
import { fixtureService } from "./chat-aap-fixture.js";

const input = createInterface({input:process.stdin})[Symbol.asyncIterator]();
const {url,deviceId,token,userId,dir} = JSON.parse((await input.next()).value!);
const db = new StateDb(dir);
db.upsertProfileBinding("chat", "https://example.test", userId, {
  enrollOnline:true, mode:"normal", deviceId, deviceSecret:"test", deviceName:"test",
  e2ePublicKey:"", e2ePrivateKey:"", allowMcp:false, allowCloudMcp:false,allowLocalMcp:false,
});
db.setActiveProfileId("chat");
const gate = new DeviceGate({stateDb:db});
const mesh = new Mesh(new Router(url), {token});
const service = fixtureService(req => console.log(JSON.stringify(req)));
mesh.mount(service,{instanceId:deviceId,acceptTunnels:true,strict:true,accessLog:false,interceptors:[gate.createRemoteInterceptor()]});
const server = await mesh.startServing({instanceId:deviceId,strict:true,accessLog:false});
console.log("ready");
await input.next();
await server.close({drain:false});
await mesh.close();
gate.dispose();
db.close();
