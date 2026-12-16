"""Bounded in-memory daemon contention diagnostics, exercised with fake servers only."""

from __future__ import annotations

import sys
import threading
import unittest
from collections import Counter
from http.server import BaseHTTPRequestHandler
from typing import Any
from unittest import mock

import test_mailbox_daemon

SCRIPTS = test_mailbox_daemon.SCRIPTS
sys.path.insert(0, str(SCRIPTS))
import mailbox_daemon as daemon  # noqa: E402


class FakeServer(daemon.HTTPDaemon):
    def __init__(self) -> None:
        self.guard = threading.RLock()
        self.stopping = threading.Event()
        self.diagnostics = daemon.ContentionDiagnostics()
        self.connections: set[Any] = set()
        self.waits: Counter[str] = Counter()
        self.active_waits = 0
        self.info = {"instance": "fake-instance", "url": "http://127.0.0.1:1/mcp", "pid": 1}
        self.discarded: list[Any] = []
        self.legacy: dict[str, tuple[Any, float]] = {}
        self.commit = threading.Lock()
        self.events: set[threading.Event] = set()
        self.mutations: set[object] = set()
        self.drained = threading.Condition(self.guard)

    def shutdown_request(self, request: Any) -> None:
        self.discarded.append(request)


class FakeRequest:
    def __init__(self) -> None:
        self.sent: list[bytes] = []
        self.timeout: float | None = None

    def sendall(self, data: bytes) -> None:
        self.sent.append(data)

    def settimeout(self, timeout: float) -> None:
        self.timeout = timeout


class FakeHandler:
    def __init__(self, server: FakeServer, path: str = "/health") -> None:
        self.server = server
        self.path = path
        self.replies: list[tuple[int, dict[str, Any] | None]] = []

    def authorize(self) -> bool:
        return True

    def reply(self, status: int, body: dict[str, Any] | None = None, headers: Any = None) -> None:
        self.replies.append((status, body))


class CapacityDiagnosticsTests(unittest.TestCase):
    def test_health_snapshot_is_additive_bounded_and_payload_free(self):
        server = FakeServer()
        server.connections.update({object(), object()})
        server.active_waits = 1
        server.waits["caller"] = 1
        server.diagnostics.connection_opened(3)
        server.diagnostics.request_started()
        server.diagnostics.request_started()
        server.diagnostics.request_finished(0.25, wait=True)
        server.diagnostics.request_started()
        server.diagnostics.request_finished(0.005)
        server.diagnostics.waits_active(2)
        server.diagnostics.rejected_connections = 1
        server.diagnostics.rejected_waits = 2
        server.diagnostics.rejected_legacy_sessions = 3

        health = daemon.health_snapshot(server)

        self.assertEqual(health["instance"], "fake-instance")
        self.assertEqual(health["activeWaits"], 1)
        self.assertEqual(health["activeConnections"], 2)
        self.assertEqual(health["activeRequests"], 1)
        self.assertEqual(health["maxConnections"], daemon.MAX_CONNECTIONS)
        self.assertEqual(health["maxWaits"], daemon.MAX_WAITS)
        self.assertEqual(health["maxCallerWaits"], daemon.CALLER_WAITS)
        self.assertEqual(health["maxLegacySessions"], daemon.MAX_LEGACY)
        self.assertEqual(health["rejectedConnections"], 1)
        self.assertEqual(health["rejectedWaits"], 2)
        self.assertEqual(health["rejectedLegacySessions"], 3)
        self.assertEqual(health["overloadRejections"], 6)
        self.assertEqual(health["highWaterConnections"], 3)
        self.assertEqual(health["highWaterRequests"], 2)
        self.assertEqual(health["highWaterWaits"], 2)
        self.assertEqual(health["handlerLatencyP95Ms"], 5.0)
        self.assertEqual(health["handlerLatencySamples"], 1)
        self.assertEqual(health["handlerLatencyWindow"], daemon.LATENCY_WINDOW)
        self.assertEqual(health["waitLatencyP95Ms"], 250.0)
        self.assertEqual(health["waitLatencySamples"], 1)
        self.assertEqual(health["waitLatencyWindow"], daemon.LATENCY_WINDOW)
        self.assertNotIn("caller", health)
        self.assertNotIn("waits", health)
        del health["instance"]
        self.assertIn("instance", server.info)

    def test_health_get_handler_uses_snapshot_without_network(self):
        server = FakeServer()
        handler = FakeHandler(server)
        daemon.DaemonHandler.do_GET(handler)
        self.assertEqual(len(handler.replies), 1)
        status, body = handler.replies[0]
        self.assertEqual(status, 200)
        self.assertEqual(body["activeWaits"], 0)
        self.assertEqual(body["handlerLatencyP95Ms"], 0.0)
        self.assertEqual(body["handlerLatencySamples"], 0)
        self.assertEqual(body["handlerLatencyWindow"], daemon.LATENCY_WINDOW)
        self.assertEqual(body["waitLatencyP95Ms"], 0.0)
        self.assertEqual(body["waitLatencySamples"], 0)
        self.assertEqual(body["waitLatencyWindow"], daemon.LATENCY_WINDOW)

    def test_latency_window_is_bounded_and_reports_rough_p95(self):
        diagnostics = daemon.ContentionDiagnostics()
        for _ in range(daemon.LATENCY_WINDOW):
            diagnostics.request_started()
            diagnostics.request_finished(0.010)
        diagnostics.request_started()
        diagnostics.request_finished(5.0)
        self.assertEqual(len(diagnostics.latencies), daemon.LATENCY_WINDOW)
        self.assertEqual(daemon._p95_ms(diagnostics.latencies), 10.0)

        for _ in range(daemon.LATENCY_WINDOW):
            diagnostics.request_started()
            diagnostics.request_finished(0.020)
        self.assertEqual(len(diagnostics.latencies), daemon.LATENCY_WINDOW)
        self.assertEqual(daemon._p95_ms(diagnostics.latencies), 20.0)
        self.assertEqual(daemon._p95_ms(type(diagnostics.latencies)()), 0.0)

    def test_diagnostics_track_active_pairs_and_high_water(self):
        diagnostics = daemon.ContentionDiagnostics()
        diagnostics.request_started()
        diagnostics.request_started()
        self.assertEqual((diagnostics.active_requests, diagnostics.high_water_requests), (2, 2))
        diagnostics.request_finished(0.001)
        diagnostics.request_finished(0.002)
        self.assertEqual((diagnostics.active_requests, diagnostics.high_water_requests), (0, 2))
        diagnostics.connection_opened(2)
        diagnostics.connection_opened(1)
        diagnostics.waits_active(4)
        diagnostics.waits_active(3)
        self.assertEqual((diagnostics.high_water_connections, diagnostics.high_water_waits), (2, 4))

    def test_handle_one_request_ignores_idle_connection_waits(self):
        for parsed in (None, False):
            with self.subTest(parsed=parsed):
                server = FakeServer()
                handler = object.__new__(daemon.DaemonHandler)
                handler.server = server

                def idle(self: Any, parsed: bool | None = parsed) -> None:
                    if parsed is not None:
                        self.parse_request()

                def parse(self: Any, parsed: bool | None = parsed) -> bool:
                    return bool(parsed)

                with (
                    mock.patch.object(BaseHTTPRequestHandler, "handle_one_request", idle),
                    mock.patch.object(BaseHTTPRequestHandler, "parse_request", parse),
                ):
                    handler.handle_one_request()
                self.assertEqual(server.diagnostics.active_requests, 0)
                self.assertEqual(server.diagnostics.high_water_requests, 0)
                self.assertEqual(len(server.diagnostics.latencies), 0)
                self.assertEqual(len(server.diagnostics.wait_latencies), 0)

    def test_handle_one_request_counts_only_after_valid_parse_and_on_error(self):
        server = FakeServer()
        handler = object.__new__(daemon.DaemonHandler)
        handler.server = server
        observed: list[int] = []

        def normal(self: Any) -> None:
            observed.append(server.diagnostics.active_requests)
            if self.parse_request():
                observed.append(server.diagnostics.active_requests)

        with (
            mock.patch.object(BaseHTTPRequestHandler, "handle_one_request", normal),
            mock.patch.object(BaseHTTPRequestHandler, "parse_request", lambda self: True),
            mock.patch.object(daemon.time, "monotonic", side_effect=[10.0, 10.25]),
        ):
            handler.handle_one_request()
        self.assertEqual(observed, [0, 1])
        self.assertEqual(server.diagnostics.active_requests, 0)
        self.assertEqual(server.diagnostics.high_water_requests, 1)
        self.assertEqual(len(server.diagnostics.latencies), 1)
        self.assertAlmostEqual(server.diagnostics.latencies[0], 0.25)
        self.assertEqual(len(server.diagnostics.wait_latencies), 0)

        failing = FakeServer()
        fail_handler = object.__new__(daemon.DaemonHandler)
        fail_handler.server = failing

        def fail(self: Any) -> None:
            self.parse_request()
            raise ValueError("synthetic handler failure")

        with (
            mock.patch.object(BaseHTTPRequestHandler, "handle_one_request", fail),
            mock.patch.object(BaseHTTPRequestHandler, "parse_request", lambda self: True),
            mock.patch.object(daemon.time, "monotonic", side_effect=[20.0, 20.5]),
        ):
            with self.assertRaisesRegex(ValueError, "synthetic handler failure"):
                fail_handler.handle_one_request()
        self.assertEqual(failing.diagnostics.active_requests, 0)
        self.assertEqual(failing.diagnostics.high_water_requests, 1)
        self.assertEqual(len(failing.diagnostics.latencies), 1)
        self.assertAlmostEqual(failing.diagnostics.latencies[0], 0.5)
        self.assertEqual(len(failing.diagnostics.wait_latencies), 0)

    def test_long_poll_latency_is_reported_separately_from_handler_p95(self):
        server = FakeServer()
        handler = object.__new__(daemon.DaemonHandler)
        handler.server = server

        def long_wait(self: Any) -> None:
            self.parse_request()
            self._request_is_wait = True

        with (
            mock.patch.object(BaseHTTPRequestHandler, "handle_one_request", long_wait),
            mock.patch.object(BaseHTTPRequestHandler, "parse_request", lambda self: True),
            mock.patch.object(daemon.time, "monotonic", side_effect=[30.0, 32.0]),
        ):
            handler.handle_one_request()
        health = daemon.health_snapshot(server)
        self.assertEqual(server.diagnostics.active_requests, 0)
        self.assertEqual(health["handlerLatencySamples"], 0)
        self.assertEqual(health["handlerLatencyP95Ms"], 0.0)
        self.assertEqual(health["waitLatencySamples"], 1)
        self.assertEqual(health["waitLatencyP95Ms"], 2000.0)

        for _ in range(daemon.LATENCY_WINDOW):
            diagnostics = server.diagnostics
            diagnostics.request_started()
            diagnostics.request_finished(30.0, wait=True)
        self.assertEqual(len(server.diagnostics.wait_latencies), daemon.LATENCY_WINDOW)

    def test_legacy_batch_wait_latency_is_separate_from_normal_batches(self):
        requests = [
            {
                "jsonrpc": "2.0",
                "id": 1,
                "method": "tools/call",
                "params": {"name": "wait", "arguments": {"timeoutSeconds": 5}},
            }
        ]
        for wait_batch in (True, False):
            with self.subTest(wait_batch=wait_batch):
                batch_server = FakeServer()
                batch_server.legacy["session"] = (mock.Mock(), daemon.time.monotonic())
                handler = object.__new__(daemon.DaemonHandler)
                handler.server = batch_server
                handler.headers = {"Mcp-Session-Id": "session"}
                handler.connection = object()
                handler.reply = lambda *args, **kwargs: None

                def respond(protocol_server: Any, request: Any, cancelled: Any) -> dict[str, Any]:
                    return {"jsonrpc": "2.0", "id": request["id"], "result": {}}

                def handle(self: Any, wait_batch: bool = wait_batch) -> None:
                    self.parse_request()
                    self.legacy_batch(requests if wait_batch else [{**requests[0], "params": {"name": "ping"}}])

                with (
                    mock.patch.object(BaseHTTPRequestHandler, "handle_one_request", handle),
                    mock.patch.object(BaseHTTPRequestHandler, "parse_request", lambda self: True),
                    mock.patch.object(daemon.protocol, "respond", respond),
                    mock.patch.object(daemon.select, "select", lambda *args: ([], [], [])),
                ):
                    handler.handle_one_request()
                if wait_batch:
                    self.assertEqual(len(batch_server.diagnostics.wait_latencies), 1)
                    self.assertEqual(len(batch_server.diagnostics.latencies), 0)
                else:
                    self.assertEqual(len(batch_server.diagnostics.wait_latencies), 0)
                    self.assertEqual(len(batch_server.diagnostics.latencies), 1)
                self.assertEqual(batch_server.diagnostics.active_requests, 0)

    def test_process_request_enforces_connection_capacity_with_rejection_count(self):
        server = FakeServer()
        request = FakeRequest()
        with mock.patch.object(daemon.socketserver.ThreadingMixIn, "process_request") as dispatch:
            daemon.HTTPDaemon.process_request(server, request, ("127.0.0.1", 1))
        self.assertEqual(server.diagnostics.rejected_connections, 0)
        self.assertEqual(server.diagnostics.high_water_connections, 1)
        self.assertIn(request, server.connections)
        self.assertEqual(request.timeout, daemon.READ_TIMEOUT)
        dispatch.assert_called_once_with(request, ("127.0.0.1", 1))

        full = FakeServer()
        full.connections.update(object() for _ in range(daemon.MAX_CONNECTIONS))
        rejected = FakeRequest()
        with mock.patch.object(daemon.socketserver.ThreadingMixIn, "process_request") as dispatch:
            daemon.HTTPDaemon.process_request(full, rejected, ("127.0.0.1", 1))
        self.assertEqual(full.diagnostics.rejected_connections, 1)
        self.assertEqual(full.discarded, [rejected])
        self.assertTrue(rejected.sent and b"503" in rejected.sent[0])
        self.assertEqual(full.diagnostics.high_water_connections, 0)
        dispatch.assert_not_called()

        stopping = FakeServer()
        stopping.stopping.set()
        stopped = FakeRequest()
        daemon.HTTPDaemon.process_request(stopping, stopped, ("127.0.0.1", 1))
        self.assertEqual(stopping.diagnostics.rejected_connections, 0)
        self.assertEqual(stopping.discarded, [stopped])
        self.assertTrue(stopped.sent and b"503" in stopped.sent[0])


if __name__ == "__main__":
    unittest.main()
