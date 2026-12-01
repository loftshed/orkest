import curses
import sys
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[3] / "src/py"))

import peer_picker as picker  # noqa: E402


class PeerPickerTest(unittest.TestCase):
    def test_filter_move_and_cancel(self):
        screen = mock.Mock()
        screen.getmaxyx.return_value = (8, 48)
        screen.get_wch.side_effect = ["Z", curses.KEY_BACKSPACE, "M", curses.KEY_DOWN, "\n"]
        names = {"one": "first-model", "two": "second-model", "three": "third-agent"}
        self.assertEqual(picker.pick(screen, names, names), ("two", False))
        screen.get_wch.side_effect = ["x", "\n", "\x1b"]
        self.assertIsNone(picker.pick(screen, names, names))
        screen.get_wch.side_effect = ["\n", "\x1b"]
        self.assertIsNone(picker.pick(screen, {}, {}))
        screen.get_wch.side_effect = ["p", "\t", "\n"]
        self.assertEqual(picker.pick(screen, {}, {"outside": "peer"}), ("outside", True))

    def test_uses_live_project_routing_names_excluding_current_session(self):
        base = Path("/mail")
        peer = {"cwd": "/repo", "remotes": ["remote"], "repo": "/repo/.git", "session": "mine", "name": "me"}
        rows = [
            peer,
            {**peer, "repo": "/clone/.git", "session": "other", "name": "peer-full", "focus": "my task"},
            {**peer, "repo": "/other/.git", "remotes": [], "session": "elsewhere"},
            {**peer, "session": "invalid", "name": "peer\n"},
        ]
        target = picker.Target("w1:p1", "term-A", "mine", "/repo")
        with mock.patch.object(picker.mailbox, "peers", return_value=rows) as peers:
            local, all_peers = picker.choices(base, target)
            self.assertEqual(local, {"other": "peer-full"})
            self.assertEqual(all_peers, {"other": "peer-full", "elsewhere": "me"})
            peers.assert_called_once_with(base, prune_dead=False)

    def test_selected_session_uses_current_name_and_inserts_only_literal_text(self):
        target = picker.Target("w1:p1", "term-A", "s1", "/repo")
        for socket, pane, expected in [
            (None, "w1:p1", ["herdr", "pane", "send-text", "w1:p1"]),
            ("private", "%2", ["tmux", "-L", "private", "send-keys", "-t", "%2", "-l", "--"]),
        ]:
            state = picker.Target(pane, target.terminal, target.session, target.cwd)
            with (
                self.subTest(socket=socket),
                mock.patch.dict(picker.os.environ, {"HERDR_BIN_PATH": "herdr"}),
                mock.patch.object(picker, "read_target", return_value=state),
                mock.patch.object(
                    picker, "choices", side_effect=[({"other": "old-name"}, {}), ({"other": "full-new-name"}, {})]
                ),
                mock.patch.object(picker.curses, "wrapper", return_value=("other", False)),
                mock.patch.object(picker.subprocess, "run") as send,
            ):
                self.assertEqual(picker.insert(socket, pane), 0)
                self.assertEqual(send.call_args.args[0], [*expected, "full-new-name"])

    def test_cancel_departed_peer_and_replaced_prompt_never_insert(self):
        before = picker.Target("p1", "term-A", "s1", "/repo")
        after = picker.Target("p1", "term-A", "s2", "/repo")
        for selected, target in [(None, before), ("other", before), ("other", after)]:
            with (
                self.subTest(selected=selected, target=target),
                mock.patch.object(picker, "read_target", side_effect=[before, target]),
                mock.patch.object(picker, "choices", side_effect=[({"other": "peer"}, {}), ({}, {})]),
                mock.patch.object(picker.curses, "wrapper", return_value=(selected, False) if selected else None),
                mock.patch.object(picker.subprocess, "run") as send,
            ):
                if selected:
                    with self.assertRaises(ValueError):
                        picker.insert(None, "p1")
                else:
                    self.assertEqual(picker.insert(None, "p1"), 0)
                send.assert_not_called()
