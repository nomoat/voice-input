package com.nomoat.voiceinput

import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

@OptIn(ExperimentalCoroutinesApi::class)
class StandbyTest {
    private fun TestScope.session(sockets: FakeSockets, mic: FakeMicrophone, standby: VoiceStandby) = VoiceSession(
        VoiceSessionOptions(
            url = "wss://test",
            store = MemoryVoiceStore(),
            languages = listOf("zh-CN"),
            target = "t",
            capture = mic,
            socket = sockets,
            standby = standby,
            scope = backgroundScope,
            token = { "t" },
        ),
    )

    private val ready = """{"type":"ready","maxMs":1200000}"""
    private val authed = """{"type":"authed"}"""

    @Test
    fun aSilentStandbySocketFallsBackToANewOneWithoutLosingAudio() = runTest {
        val sockets = FakeSockets()
        val mic = FakeMicrophone()
        val standby = VoiceStandby("wss://test", { "t" }, sockets, backgroundScope)
        val release = standby.hold()
        runCurrent()
        sockets.last.open()
        assertEquals("auth", sockets.last.json.first().getString("type"))
        sockets.last.server(authed)
        assertTrue(standby.isReady)
        val s = session(sockets, mic, standby)
        s.start(VoiceMode.HandsFree)
        runCurrent()
        assertEquals(VoiceConnection.Online, s.state.value.connection)
        val start = sockets.last.json.last()
        assertEquals("start", start.getString("type"))
        assertFalse(start.has("token"))
        mic.frames(5)
        assertEquals(5, sockets.all[0].frames)
        advanceTimeBy(3_001)
        runCurrent()
        assertTrue(sockets.all[0].closed)
        advanceTimeBy(600)
        runCurrent()
        assertEquals(2, sockets.all.size)
        sockets.last.open()
        sockets.last.server(authed)
        runCurrent()
        assertEquals("start", sockets.last.json.last().getString("type"))
        assertEquals(5, sockets.last.frames)
        sockets.last.server(ready)
        assertEquals(VoiceConnection.Online, s.state.value.connection)
        s.abandon()
        release()
        standby.close()
    }

    @Test
    fun aRefusedSignInStopsRetryingAndThePressConnectsWithItsToken() = runTest {
        val sockets = FakeSockets()
        val mic = FakeMicrophone()
        val standby = VoiceStandby("wss://test", { "bad" }, sockets, backgroundScope)
        val release = standby.hold()
        runCurrent()
        sockets.last.open()
        sockets.last.server("""{"type":"error","code":"unauthorized","retryable":false}""")
        assertTrue(sockets.last.closed)
        advanceTimeBy(120_000)
        runCurrent()
        assertEquals(1, sockets.all.size)
        val s = session(sockets, mic, standby)
        s.start(VoiceMode.HandsFree)
        runCurrent()
        assertEquals(2, sockets.all.size)
        assertEquals(VoiceConnection.Connecting, s.state.value.connection)
        sockets.last.open()
        assertEquals("t", sockets.last.json.first().getString("token"))
        s.abandon()
        release()
        standby.close()
    }

    @Test
    fun theSharedStandbyClosesThePreviousAccountsSocket() = runTest {
        val sockets = FakeSockets()
        val a = VoiceStandby.shared("alice", "wss://test", { "t" }, sockets, backgroundScope)
        a.hold()
        runCurrent()
        sockets.last.open()
        sockets.last.server(authed)
        assertTrue(a.isReady)
        assertTrue(VoiceStandby.shared("alice", "wss://test", { "t" }, sockets, backgroundScope) === a)
        val b = VoiceStandby.shared("bob", "wss://test", { "t" }, sockets, backgroundScope)
        assertFalse(a === b)
        assertFalse(a.isReady)
        assertTrue(sockets.all[0].closed)
        VoiceStandby.closeShared()
    }
}
