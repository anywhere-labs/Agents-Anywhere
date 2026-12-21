package dev.agentsanywhere.v3.core

import dev.agentsanywhere.v3.core.auth.ProxiedHttpResponse
import dev.agentsanywhere.v3.core.bridge.BridgeInsets
import dev.agentsanywhere.v3.core.bridge.BridgeOutboundQueue
import dev.agentsanywhere.v3.core.bridge.BridgeRoute
import dev.agentsanywhere.v3.core.bridge.BridgeTerminalDuplex
import dev.agentsanywhere.v3.core.bridge.BridgeTheme
import dev.agentsanywhere.v3.core.bridge.BridgeTransportDispatcher
import dev.agentsanywhere.v3.core.bridge.NativeBridgeProtocol
import dev.agentsanywhere.v3.core.bridge.NativeToWebMessage
import dev.agentsanywhere.v3.core.bridge.WebToNativeMessage
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.flowOf
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import java.util.Base64
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertIs
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

class BridgeProtocolTest {
    private val compatJson = Json { ignoreUnknownKeys = true }

    @Test
    fun nativeToWebMessagesMatchIosWireFieldNamesByteForByte() {
        val theme = NativeToWebMessage.ChromeTheme(
            BridgeTheme(
                scheme = "dark",
                insets = BridgeInsets(top = 64.0, bottom = 92.0, left = 0.0, right = 0.0),
                fontScale = 1.15,
                reduceMotion = true,
                highContrast = true,
            ),
        ).toJsonObject()
        assertEquals(3, theme["v"].int)
        assertEquals("chrome.theme", theme["type"].str)
        assertEquals("dark", theme["scheme"].str)
        assertEquals(64.0, theme["insets"].asObj?.get("top").double)
        assertEquals(92.0, theme["insets"].asObj?.get("bottom").double)
        assertEquals(1.15, theme["font_scale"].double)
        assertEquals(true, theme["reduce_motion"].bool)
        assertEquals(true, theme["high_contrast"].bool)
        val hostCaps = (theme["host_capabilities"] as? kotlinx.serialization.json.JsonArray)?.mapNotNull { it.str }
        assertNotNull(hostCaps)
        assertTrue("nav.open_route" in hostCaps)
        assertTrue("nav.export_context" in hostCaps)

        val route = NativeToWebMessage.ChromeRoute(
            BridgeRoute(kind = "chat", deviceId = "dev-1", sessionId = "claude:s1", encrypted = true, readonly = false),
        ).toJsonObject()
        assertEquals("chrome.route", route["type"].str)
        assertEquals("chat", route["kind"].str)
        assertEquals("dev-1", route["device_id"].str)
        assertEquals("claude:s1", route["session_id"].str)
        assertEquals(true, route["encrypted"].bool)
        assertNull(route["is_shared"])

        val sharedChatRoute = NativeToWebMessage.ChromeRoute(
            BridgeRoute(
                kind = "chat",
                deviceId = "dev-shared",
                sessionId = "claude:s2",
                userId = "usr-collab",
                isShared = true,
                sharedOwnerName = "Alice",
            ),
        ).toJsonObject()
        assertEquals(true, sharedChatRoute["is_shared"].bool)
        assertEquals("Alice", sharedChatRoute["shared_owner_name"].str)

        // Backward-compatibility: legacy BridgeRoute JSON omitting `is_shared` / `shared_owner_name` / `paired_device_ids` decodes cleanly.
        val legacyDecoded = compatJson.decodeFromString(
            BridgeRoute.serializer(),
            """{"kind":"chat","device_id":"dev-1","session_id":"s1"}""",
        )
        assertEquals("chat", legacyDecoded.kind)
        assertNull(legacyDecoded.isShared)
        assertNull(legacyDecoded.sharedOwnerName)
        assertNull(legacyDecoded.pairedDeviceIds)

        val orchesRoute = NativeToWebMessage.ChromeRoute(
            BridgeRoute(
                kind = "orches",
                userId = "usr-1",
                pairedDeviceIds = listOf("dev-enc-1", "dev-enc-2"),
            ),
        ).toJsonObject()
        assertEquals("orches", orchesRoute["kind"].str)
        assertEquals("usr-1", orchesRoute["user_id"].str)
        val pairedIds = orchesRoute["paired_device_ids"] as? kotlinx.serialization.json.JsonArray
        assertNotNull(pairedIds)
        assertEquals(listOf("dev-enc-1", "dev-enc-2"), pairedIds.map { it.str })

        val cached = NativeToWebMessage.AapCached("dev-1", "s1", buildJsonObject { put("epoch", "e1") }).toJsonObject()
        assertEquals("aap.cached", cached["type"].str)
        assertEquals(true, cached["stale"].bool)

        val trigger = NativeToWebMessage.ChromeActionTrigger("new_folder").toJsonObject()
        assertEquals("chrome.action_trigger", trigger["type"].str)
        assertEquals("new_folder", trigger["action_id"].str)

        val prefs = NativeToWebMessage.ChromePrefs(
            mapOf(
                "detail" to JsonPrimitive("normal"),
                "subagent_detail" to JsonPrimitive("verbose"),
                "send_while_running" to JsonPrimitive("steer"),
            ),
        ).toJsonObject()
        assertEquals(3, prefs["v"].int)
        assertEquals("chrome.prefs", prefs["type"].str)
        assertEquals("normal", prefs["detail"].str)
        assertEquals("verbose", prefs["subagent_detail"].str)
        assertEquals("steer", prefs["send_while_running"].str)
    }

    @Test
    fun webToNativeParserHandlesAllSharedProtocolMessagesAndRejectsWrongVersion() {
        // Wrong version dropped
        assertNull(WebToNativeMessage.parseJson("""{"v":2,"type":"ready"}"""))

        val ready = assertIs<WebToNativeMessage.Ready>(
            WebToNativeMessage.parseJson("""{"v":3,"type":"ready","version":"3.0.0","protocol":"aa.native/3","capabilities":["batch","rpc"]}"""),
        )
        assertEquals("aa.native/3", ready.protocolName)
        assertEquals(listOf("batch", "rpc"), ready.capabilities)

        val actions = assertIs<WebToNativeMessage.ChromeActions>(
            WebToNativeMessage.parseJson(
                """{"v":3,"type":"chrome.actions","title":"云盘","subtitle":"/报告","can_go_back":true,"actions":[{"id":"upload","label":"上传","symbol":"Upload"}]}""",
            ),
        )
        assertEquals("云盘", actions.title)
        assertEquals(true, actions.canGoBack)
        assertEquals(1, actions.actions.size)
        assertEquals("upload", actions.actions[0].id)

        val confirm = assertIs<WebToNativeMessage.UiConfirm>(
            WebToNativeMessage.parseJson(
                """{"v":3,"type":"ui.confirm","req_id":"r1","title":"删除文件","confirm_label":"删除","destructive":true}""",
            ),
        )
        assertTrue(confirm.destructive)
        assertEquals("删除", confirm.confirmLabel)

        val menu = assertIs<WebToNativeMessage.UiMenu>(
            WebToNativeMessage.parseJson(
                """{"v":3,"type":"ui.menu","req_id":"r2","options":[{"id":"rename","label":"重命名","symbol":"Pencil"}]}""",
            ),
        )
        assertEquals("rename", menu.options[0].id)

        val sheet = assertIs<WebToNativeMessage.NavOpenSheet>(
            WebToNativeMessage.parseJson(
                """{"v":3,"type":"nav.open_sheet","kind":"agent_settings","title":"Claude 设置","device_id":"dev-1","params":{"agent_id":"claude"}}""",
            ),
        )
        assertEquals("agent_settings", sheet.kind)
        assertEquals("claude", sheet.params?.get("agent_id").str)

        val term = assertIs<WebToNativeMessage.TermRaw>(
            WebToNativeMessage.parseJson("""{"v":3,"type":"term.input","terminal_id":"t1","data":"bHM="}"""),
        )
        assertEquals("term.input", term.type)

        val lockOn = assertIs<WebToNativeMessage.ChromeGestureLock>(
            WebToNativeMessage.parseJson("""{"v":3,"type":"chrome.gesture_lock","horizontal":true}"""),
        )
        assertTrue(lockOn.horizontal)

        val lockOff = assertIs<WebToNativeMessage.ChromeGestureLock>(
            WebToNativeMessage.parseJson("""{"v":3,"type":"chrome.gesture_lock","horizontal":false}"""),
        )
        assertFalse(lockOff.horizontal)

        // Missing optional field fails open (`horizontal = false`) so the drawer never stays locked.
        val lockDefault = assertIs<WebToNativeMessage.ChromeGestureLock>(
            WebToNativeMessage.parseJson("""{"v":3,"type":"chrome.gesture_lock"}"""),
        )
        assertFalse(lockDefault.horizontal)

        // Unknown future messages degrade gracefully to `Unknown` for cross-version compatibility.
        val unknown = assertIs<WebToNativeMessage.Unknown>(
            WebToNativeMessage.parseJson("""{"v":3,"type":"chrome.future_hint","enabled":true}"""),
        )
        assertEquals("chrome.future_hint", unknown.type)

        // Explicit `nav.download_file` message supports optional `filename` and rejects missing required fields.
        val dlWithName = assertIs<WebToNativeMessage.NavDownloadFile>(
            WebToNativeMessage.parseJson(
                """{"v":3,"type":"nav.download_file","device_id":"dev-1","path":"/work/report.pdf","filename":"report.pdf"}""",
            ),
        )
        assertEquals("dev-1", dlWithName.deviceId)
        assertEquals("/work/report.pdf", dlWithName.path)
        assertEquals("report.pdf", dlWithName.filename)

        val dlWithoutName = assertIs<WebToNativeMessage.NavDownloadFile>(
            WebToNativeMessage.parseJson(
                """{"v":3,"type":"nav.download_file","device_id":"dev-1","path":"/work/notes.txt"}""",
            ),
        )
        assertEquals("dev-1", dlWithoutName.deviceId)

        // `nav.open_route` supports optional device/tab/section/slug/canonical_url fields and rejects missing kind.
        val navDeviceRoute = assertIs<WebToNativeMessage.NavOpenRoute>(
            WebToNativeMessage.parseJson(
                """{"v":3,"type":"nav.open_route","kind":"device","device_id":"dev-1","tab":"previews","canonical_url":"aa://devices/dev-1?tab=previews"}""",
            ),
        )
        assertEquals("device", navDeviceRoute.kind)
        assertEquals("dev-1", navDeviceRoute.deviceId)
        assertEquals("previews", navDeviceRoute.tab)
        assertEquals("aa://devices/dev-1?tab=previews", navDeviceRoute.canonicalUrl)

        val navOrchesRoute = assertIs<WebToNativeMessage.NavOpenRoute>(
            WebToNativeMessage.parseJson("""{"v":3,"type":"nav.open_route","kind":"orches"}"""),
        )
        assertEquals("orches", navOrchesRoute.kind)
        assertNull(navOrchesRoute.deviceId)

        assertNull(WebToNativeMessage.parseJson("""{"v":3,"type":"nav.open_route"}"""))
        assertEquals("/work/notes.txt", dlWithoutName.path)
        assertNull(dlWithoutName.filename)

        assertNull(WebToNativeMessage.parseJson("""{"v":3,"type":"nav.download_file","device_id":"dev-1"}"""))

        // `nav.export_context` parses valid device/session IDs and rejects missing or empty IDs.
        val exportCtx = assertIs<WebToNativeMessage.NavExportContext>(
            WebToNativeMessage.parseJson(
                """{"v":3,"type":"nav.export_context","device_id":"dev-1","session_id":"claude:s1"}""",
            ),
        )
        assertEquals("dev-1", exportCtx.deviceId)
        assertEquals("claude:s1", exportCtx.sessionId)
        assertNull(WebToNativeMessage.parseJson("""{"v":3,"type":"nav.export_context","device_id":"dev-1"}"""))
        assertNull(WebToNativeMessage.parseJson("""{"v":3,"type":"nav.export_context","device_id":"","session_id":"claude:s1"}"""))
    }

    @Test
    fun outboundQueueBuffersUntilReadyBatchesMultipleAndEscapesLineSeparators() {
        val q = BridgeOutboundQueue()
        assertFalse(q.enqueue(NativeToWebMessage.ChromeLocale("zh-CN")))
        assertFalse(q.enqueue(NativeToWebMessage.Scroll("bottom")))
        assertNull(q.flushIfReady())

        val flushed = assertNotNull(q.markReady())
        assertEquals("batch", flushed["type"].str)
        assertEquals(NativeBridgeProtocol.VERSION, flushed["v"].int)
        assertEquals(2, flushed["messages"].asArr?.size)

        // Single message after ready is not wrapped in batch.
        assertTrue(q.enqueue(NativeToWebMessage.UiResult("r1", JsonPrimitive("ok\u2028line\u2029sep"))))
        val single = assertNotNull(q.flushIfReady())
        assertEquals("ui.result", single["type"].str)
        val js = BridgeOutboundQueue.javaScriptDispatchCall(single)
        assertTrue(js.startsWith("window.aa && window.aa.receive("))
        assertFalse(js.contains('\u2028'))
        assertFalse(js.contains('\u2029'))
        assertTrue(js.contains("\\u2028"))
        assertTrue(js.contains("\\u2029"))
    }

    @Test
    fun outboundQueueCoalescesConsecutiveItemUpsertsPreservesBoundariesAndPatchesPendingThemeBottom() {
        val q = BridgeOutboundQueue()
        q.markReady()

        fun upsert(turnId: String, itemId: String, text: String) = NativeToWebMessage.AapEvent(
            deviceId = "dev-1",
            sessionId = "s-1",
            event = buildJsonObject {
                put("type", "item_upsert")
                put("turn_id", turnId)
                put("item", buildJsonObject { put("id", itemId); put("text", text) })
            },
        )

        // Rapid cumulative bursts for two items coalesce in place while preserving relative order.
        q.enqueue(upsert("t1", "m1", "Hello"))
        q.enqueue(upsert("t1", "m2", "Tool 1"))
        q.enqueue(upsert("t1", "m1", "Hello world"))
        q.enqueue(upsert("t1", "m1", "Hello world!"))
        // Non-item_upsert boundary stops coalescing across lifecycle transitions.
        q.enqueue(
            NativeToWebMessage.AapEvent(
                deviceId = "dev-1",
                sessionId = "s-1",
                event = buildJsonObject { put("type", "turn_done"); put("turn_id", "t1") },
            ),
        )
        q.enqueue(upsert("t1", "m1", "Final after boundary"))

        val flushed = assertNotNull(q.flushIfReady())
        assertEquals("batch", flushed["type"].str)
        val messages = flushed["messages"].asArr!!
        assertEquals(4, messages.size)
        assertEquals("Hello world!", messages[0].asObj?.get("event").asObj?.get("item").asObj?.get("text").str)
        assertEquals("Tool 1", messages[1].asObj?.get("event").asObj?.get("item").asObj?.get("text").str)
        assertEquals("turn_done", messages[2].asObj?.get("event").asObj?.get("type").str)
        assertEquals("Final after boundary", messages[3].asObj?.get("event").asObj?.get("item").asObj?.get("text").str)

        // Queued `chrome.theme` bottom inset is patched atomically when IME updates `--aa-inset-bottom`.
        q.enqueue(
            NativeToWebMessage.ChromeTheme(
                BridgeTheme(scheme = "dark", insets = BridgeInsets(top = 64.0, bottom = 94.0)),
            ),
        )
        q.patchPendingChromeThemeBottom(440.0)
        val themeEnv = assertNotNull(q.flushIfReady())
        assertEquals(440.0, BridgeOutboundQueue.envelopeChromeThemeBottomDp(themeEnv))
        assertEquals(64.0, themeEnv["insets"].asObj?.get("top").double)

        // Older prepend detector distinguishes real turn prepends from empty error-recovery slices.
        val nonEmptyOlder = NativeToWebMessage.AapOlder(
            "dev-1",
            "s-1",
            buildJsonObject {
                put("epoch", "e1")
                put("turns", kotlinx.serialization.json.JsonArray(listOf(buildJsonObject { put("id", "t0") })))
                put("has_more", true)
            },
        ).toJsonObject()
        val emptyFallbackOlder = NativeToWebMessage.AapOlder(
            "dev-1",
            "s-1",
            buildJsonObject {
                put("epoch", "e1")
                put("turns", kotlinx.serialization.json.JsonArray(emptyList()))
                put("has_more", true)
            },
        ).toJsonObject()
        assertTrue(BridgeOutboundQueue.envelopeContainsOlderPrepend(nonEmptyOlder))
        assertFalse(BridgeOutboundQueue.envelopeContainsOlderPrepend(emptyFallbackOlder))
    }

    @OptIn(ExperimentalCoroutinesApi::class)
    @Test
    fun transportDispatcherEnforcesServiceAllowlistAndRelativeHttpPaths() = runTest {
        val sent = mutableListOf<NativeToWebMessage>()
        val dispatcher = BridgeTransportDispatcher(
            scope = this,
            sendToWeb = { sent += it },
            invokeUnary = { _, svc, method, _ -> buildJsonObject { put("called", "$svc/$method") } },
            openStream = { _, _, _, _ -> flowOf(buildJsonObject { put("seq", 1) }, buildJsonObject { put("seq", 2) }) },
            proxyHttp = { _, path, _, _ ->
                ProxiedHttpResponse(200, mapOf("content-type" to "application/json"), """{"path":"$path"}""".toByteArray())
            },
        )

        // Forbidden services MUST be blocked immediately without invoking transport.
        for (forbidden in listOf("aa.v3.LocalAdmin", "aa.v3.DeviceAdmin", "aa.v3.Control", "evil.v1.Admin")) {
            dispatcher.handle(WebToNativeMessage.RpcUnary("req-$forbidden", "dev-1", forbidden, "status", JsonObject(emptyMap())))
        }
        assertEquals(4, sent.size)
        for (msg in sent) {
            val res = assertIs<NativeToWebMessage.RpcUnaryResult>(msg)
            assertFalse(res.ok)
            assertEquals("permission_denied", res.errorCode)
        }
        sent.clear()

        // Allowed business service succeeds.
        dispatcher.handle(WebToNativeMessage.RpcUnary("req-ok", "dev-1", "aa.v3.Device", "info", JsonObject(emptyMap())))
        dispatcher.handle(WebToNativeMessage.RpcStreamOpen("st-1", "dev-1", "aa.v3.Logs", "watch", JsonObject(emptyMap())))
        // Absolute HTTP URL MUST be rejected with 403.
        dispatcher.handle(WebToNativeMessage.HttpRequest("h-bad", "GET", "https://evil.example/steal"))
        // Relative HTTP path succeeds and encodes body as base64.
        dispatcher.handle(WebToNativeMessage.HttpRequest("h-ok", "GET", "/drive/list"))
        advanceUntilIdle()

        val unaryOk = assertIs<NativeToWebMessage.RpcUnaryResult>(sent.first { it is NativeToWebMessage.RpcUnaryResult })
        assertTrue(unaryOk.ok)
        assertEquals("aa.v3.Device/info", unaryOk.data.asObj?.get("called").str)

        val streamFrames = sent.filterIsInstance<NativeToWebMessage.RpcStreamFrame>()
        assertEquals(2, streamFrames.size)
        val streamClose = assertIs<NativeToWebMessage.RpcStreamClose>(sent.first { it is NativeToWebMessage.RpcStreamClose })
        assertNull(streamClose.errorCode)

        val httpResponses = sent.filterIsInstance<NativeToWebMessage.HttpResponse>().associateBy { it.reqId }
        assertEquals(403, httpResponses["h-bad"]?.status)
        assertEquals(200, httpResponses["h-ok"]?.status)
        val decoded = String(Base64.getDecoder().decode(httpResponses["h-ok"]!!.bodyBase64))
        assertEquals("""{"path":"/drive/list"}""", decoded)
    }

    @OptIn(ExperimentalCoroutinesApi::class)
    @Test
    fun terminalDuplexBridgeForwardsAttachInputOutputAndDetach() = runTest {
        val sentToWeb = mutableListOf<NativeToWebMessage>()
        val receivedFromWeb = mutableListOf<JsonElement>()
        val outgoingFromDevice = MutableSharedFlow<JsonElement>(extraBufferCapacity = 8)
        var cancelled = false

        val fakeDuplex = object : BridgeTerminalDuplex {
            override val output = outgoingFromDevice
            override suspend fun send(frame: JsonElement) {
                receivedFromWeb += frame
            }
            override suspend fun closeSend() = Unit
            override fun cancel() {
                cancelled = true
            }
        }

        val dispatcher = BridgeTransportDispatcher(
            scope = this,
            sendToWeb = { sentToWeb += it },
            invokeUnary = { _, _, _, _ -> JsonObject(emptyMap()) },
            openStream = { _, _, _, _ -> flowOf() },
            proxyHttp = { _, _, _, _ -> ProxiedHttpResponse(200, emptyMap(), ByteArray(0)) },
            attachTerminal = { params ->
                assertEquals("dev-1", params.deviceId)
                assertEquals("term-42", params.terminalId)
                assertEquals(120L, params.cols)
                assertEquals(40L, params.rows)
                fakeDuplex
            },
        )

        dispatcher.handle(
            WebToNativeMessage.parseJson(
                """{"v":3,"type":"term.attach","device_id":"dev-1","terminal_id":"term-42","cols":120,"rows":40}""",
            )!!,
        )
        advanceUntilIdle()

        // Connector emits raw UTF-8 PTY snapshot -> Base64-encoded for Web `TerminalSession` (`term.snapshot`)
        outgoingFromDevice.emit(buildJsonObject { put("type", "snapshot"); put("data", "hello"); put("seq", 7); put("cols", 120); put("rows", 40) })
        advanceUntilIdle()
        val snap = assertIs<NativeToWebMessage.TermFrame>(sentToWeb.single())
        assertEquals("term.snapshot", snap.type)
        val snapObj = snap.toJsonObject()
        assertEquals("term-42", snapObj["terminal_id"].str)
        assertEquals("aGVsbG8=", snapObj["data"].str)
        assertEquals(7, snapObj["seq"].int)

        // Connector emits flat `control` frame -> translated to structured `controller` object
        outgoingFromDevice.emit(
            buildJsonObject {
                put("type", "control")
                put("controller_id", "cid-1")
                put("controller_label", "Android")
                put("controller_connected", true)
                put("generation", 3)
                put("you", true)
            },
        )
        advanceUntilIdle()
        val ctrl = assertIs<NativeToWebMessage.TermFrame>(sentToWeb.last()).toJsonObject()
        assertEquals("term.control", ctrl["type"].str)
        assertEquals("cid-1", ctrl["controller"].asObj?.get("client_id").str)
        assertEquals(3, ctrl["generation"].int)

        // Web sends Base64 `term.input` ("bHM=" = "ls") -> decoded to raw UTF-8 for Connector `TerminalInputFrame`
        dispatcher.handle(
            WebToNativeMessage.parseJson(
                """{"v":3,"type":"term.input","device_id":"dev-1","terminal_id":"term-42","data":"bHM=","generation":3}""",
            )!!,
        )
        advanceUntilIdle()
        assertEquals(1, receivedFromWeb.size)
        val inputObj = receivedFromWeb.single().asObj!!
        assertEquals("input", inputObj["type"].str)
        assertEquals("ls", inputObj["data"].str)
        assertEquals(3, inputObj["generation"].int)
        assertNull(inputObj["terminal_id"])

        // Web detaches -> cancels duplex
        dispatcher.handle(
            WebToNativeMessage.parseJson("""{"v":3,"type":"term.detach","terminal_id":"term-42"}""")!!,
        )
        advanceUntilIdle()
        assertTrue(cancelled)
    }
}
