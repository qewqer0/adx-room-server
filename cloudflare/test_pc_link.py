import json
import struct
import unittest
from unittest.mock import Mock
from .pc_link import handle, PACKET, LIMIT


class TestPcLink(unittest.TestCase):
    def setUp(self):
        self.sock = Mock()
        self.catalog = Mock()
        self.key = "a" * 64
        self.valid = dict(id=909, path="/api/bridge/room-package/" + self.key, method="GET", headers={}, length=0)

    def run_request(self, **changes):
        return handle(self.sock, json.dumps({**self.valid, **changes}), self.catalog)

    def test_minimal_key_only(self):
        data = b"PK" + bytes(PACKET + 43)
        self.catalog.find_room_package.return_value = data
        self.assertEqual(self.run_request(), len(data))
        self.catalog.find_room_package.assert_called_once_with(self.key)
        self.assertEqual(json.loads(self.sock.send.call_args.args[0])["status"], 200)
        chunks = [call.args[0] for call in self.sock.send_binary.call_args_list]
        self.assertEqual(len(chunks), 2)
        self.assertTrue(all(struct.unpack(">I", chunk[:4]) == (909,) for chunk in chunks))
        self.assertEqual(b"".join(chunk[4:] for chunk in chunks), data)

    def test_other_paths_and_credentials_rejected(self):
        for values in [dict(path="/api/rooms"), dict(path="/api/admin/accounts"), dict(path="/api/library/charts"),
                       dict(path="/api/bridge/room-package/../other"), dict(path=self.valid["path"] + "?q=x"),
                       dict(method="POST"), dict(id=0), dict(length=1), dict(headers={"cookie":"x"}), dict(other=1)]:
            with self.assertRaises(ValueError):
                self.run_request(**values)
        self.catalog.find_room_package.assert_not_called()

    def test_missing_or_huge(self):
        for data in (None, b"", bytes(LIMIT + 1)):
            self.catalog.find_room_package.return_value = data
            self.assertEqual(self.run_request(), 0)
            self.assertEqual(json.loads(self.sock.send.call_args.args[0])["status"], 404)
        self.sock.send_binary.assert_not_called()
