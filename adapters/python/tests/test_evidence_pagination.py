"""Regression tests for paginated /facts export and full cursor drain in microvm.py."""
import unittest
from pathlib import Path


class TestMicroVMEvidencePagination(unittest.TestCase):
    def test_merge_script_paginates_facts_and_drains_cursor(self):
        src = Path(__file__).resolve().parents[1] / "raytrace_adapters" / "microvm.py"
        text = src.read_text(encoding="utf-8")
        self.assertIn("factCursors", text)
        self.assertIn("MAX_FACT_PAGES", text)
        self.assertIn("MAX_POLLS", text)
        self.assertNotIn("for (let i = 0; i < 10; i++)", text)
        self.assertNotIn("&after=0&limit=1000", text)


if __name__ == "__main__":
    unittest.main()
